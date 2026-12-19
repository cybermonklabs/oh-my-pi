import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { installRefusalGuard } from "@oh-my-pi/pi-coding-agent/session/refusal-scope";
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

let releaseGuard: () => void;
beforeEach(() => {
	registerMockApi(MOCK_API_SOURCE);
	// A session installs the process's refusal guard; an isolated task commits in a session's process.
	releaseGuard = installRefusalGuard();
});
afterEach(() => {
	releaseGuard();
	unregisterCustomApis(MOCK_API_SOURCE);
});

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
});
