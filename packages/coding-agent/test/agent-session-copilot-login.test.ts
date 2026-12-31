import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { bundled, errorStream, type Responder, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const noKey: Responder = model => {
	throw new AIError.MissingApiKeyError(model.provider);
};
const rejected: Responder = model =>
	errorStream(model, {
		errorMessage: "401 Unauthorized",
		errorStatus: 401,
		errorId: AIError.create(AIError.Flag.AuthFailed),
	});

describe("the stored GitHub Copilot login after a failed turn", () => {
	const h = useRetryFallbackHarness();

	it.each([
		{ failure: "no key was found", respond: noKey, kept: true },
		{ failure: "GitHub rejected the token", respond: rejected, kept: false },
	])("$failure: kept is $kept", async ({ respond, kept }) => {
		await h.authStorage.credentials.set("github-copilot", [{ type: "api_key", key: "ghu_test_token" }]);
		const { session } = h.fallback({
			model: bundled("github-copilot/grok-4.6"),
			respond,
			settings: { "retry.enabled": false },
		});

		await session.prompt("Hello").catch(() => {});
		await session.waitForIdle();

		expect(h.authStorage.credentials.has("github-copilot")).toBe(kept);
	});
});
