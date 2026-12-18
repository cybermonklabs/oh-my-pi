import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { installRefusalGuard } from "@oh-my-pi/pi-coding-agent/session/refusal-scope";
import { generateSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";

/**
 * A title request goes to the title roles' models in order; a failed one hands on to the next. The title models are
 * mock-API models with real ids, so the real `completeSimple` runs to the mock's handler.
 */
const MOCK_API_SOURCE = "test/title-fallback";
const TITLE: MockResponse = { content: ["<title>Resolver Fix</title>"] };
const REFUSAL: MockResponse = {
	stopReason: "error",
	errorMessage: "cyber_policy: This content was flagged for possible cybersecurity risk.",
};

// A session installs the process's refusal guard; a title runs in a session's process.
let releaseGuard: (() => void) | undefined;
beforeEach(() => {
	registerMockApi(MOCK_API_SOURCE);
	releaseGuard = installRefusalGuard();
});
afterEach(() => {
	releaseGuard?.();
	unregisterCustomApis(MOCK_API_SOURCE);
});

function titleModels(answer: (provider: string) => MockResponse) {
	const asked: string[] = [];
	const make = (provider: string, id: string) =>
		createMockModel({
			provider,
			id,
			handler: () => {
				asked.push(`${provider}/${id}`);
				return answer(provider);
			},
		});
	return {
		asked,
		openai: make("openai", "gpt-5.5"),
		codex: make("openai-codex", "gpt-5.6-sol"),
		claude: make("anthropic", "claude-sonnet-4-5"),
	};
}

function titleFor(models: Model<Api>[]) {
	const [tiny, commit, smol] = models.map(model => `${model.provider}/${model.id}`);
	return generateSessionTitle(
		"Investigate the resolver",
		{
			getAvailable: () => models,
			getApiKey: async () => "test-key",
			getApiKeyForProvider: async () => "test-key",
			authStorage: { rotateSessionCredential: async () => false },
			resolver: () => async () => "test-key",
		} as never,
		Settings.isolated({ modelRoles: { tiny, commit, smol } }),
		"session-title",
	);
}

describe("title generation fallback", () => {
	it("tries the next model after an ordinary title failure", async () => {
		const { asked, openai, codex, claude } = titleModels(provider =>
			provider === "anthropic" ? TITLE : { stopReason: "error", errorMessage: "400 Invalid request" },
		);

		expect(await titleFor([openai, codex, claude])).toBe("Resolver Fix");
		expect(asked).toEqual(["openai/gpt-5.5", "openai-codex/gpt-5.6-sol", "anthropic/claude-sonnet-4-5"]);
	});

	it("skips the other OpenAI title model after a cyber_policy refusal and titles on Claude, with one OpenAI send", async () => {
		const { asked, openai, codex, claude } = titleModels(provider => (provider === "openai" ? REFUSAL : TITLE));

		expect(await titleFor([openai, codex, claude])).toBe("Resolver Fix");
		expect(asked).toEqual(["openai/gpt-5.5", "anthropic/claude-sonnet-4-5"]);
	});
});
