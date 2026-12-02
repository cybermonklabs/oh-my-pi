/**
 * Contract: a cooldown ends by its time alone. A catalog refresh (whole, or one provider's) keeps
 * every cooldown that has not ended, so a model that just failed is not asked again because the
 * catalog reloaded.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("ModelRegistry catalog refresh and cooldowns", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		modelRegistry.clearSuppressedSelectors();
	});

	it("keeps an unexpired cooldown across a refresh, until its time", async () => {
		const now = Date.now();
		modelRegistry.suppressSelector("openai/gpt-4o", now + 60_000);
		modelRegistry.suppressSelector("anthropic/claude-sonnet-4-5", now + 120_000);

		await modelRegistry.refresh("offline");

		expect(modelRegistry.selectorSuppressedUntil("openai/gpt-4o")).toBe(now + 60_000);
		expect(modelRegistry.selectorSuppressedUntil("anthropic/claude-sonnet-4-5")).toBe(now + 120_000);

		vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
		expect(modelRegistry.isSelectorSuppressed("openai/gpt-4o")).toBe(false);
		expect(modelRegistry.selectorSuppressedUntil("anthropic/claude-sonnet-4-5")).toBe(now + 120_000);
	});

	it("keeps a provider's unexpired cooldown across that provider's refresh", async () => {
		const now = Date.now();
		modelRegistry.suppressSelector("openai/gpt-4o", now + 60_000);

		await modelRegistry.refreshProvider("openai", "offline");

		expect(modelRegistry.selectorSuppressedUntil("openai/gpt-4o")).toBe(now + 60_000);
	});
});
