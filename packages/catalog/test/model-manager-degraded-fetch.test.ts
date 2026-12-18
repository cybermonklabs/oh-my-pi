import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const listed = {
	id: "listed-model",
	name: "listed-model",
	api: "openai-completions",
	provider: "custom",
	baseUrl: "http://127.0.0.1:1234/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: null,
} as ModelSpec<"openai-completions">;

test("a degraded dynamic result is cached non-authoritatively: served within the retry interval, refetched after it", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-degraded-fetch-"));
	try {
		const cacheDbPath = path.join(dir, "models.db");
		const state = { now: 1_000_000, fetches: 0, degraded: true };
		const options = () => ({
			providerId: "custom",
			cacheDbPath,
			cacheProviderId: "custom:degraded",
			cacheTtlMs: 2 * 60 * 60 * 1000,
			staticModels: [],
			now: () => state.now,
			fetchDynamicModels: async () => {
				state.fetches++;
				return [listed];
			},
			isDynamicFetchDegraded: () => state.degraded,
		});
		const stored = () => readModelCache("custom:degraded", 2 * 60 * 60 * 1000, () => state.now, cacheDbPath);

		const degraded = await resolveProviderModels(options(), "online");
		expect(degraded.models.map(model => model.id)).toEqual(["listed-model"]);
		expect(stored()).toMatchObject({ authoritative: false });

		// A startup within the retry interval serves the cached rows without fetching.
		state.now += 4 * 60 * 1000;
		const served = await resolveProviderModels(options(), "online-if-uncached");
		expect(state.fetches).toBe(1);
		expect(served.models.find(model => model.id === "listed-model")?.input).toEqual(["text", "image"]);

		// After it, a startup discovers again; a complete answer is cached authoritatively.
		state.now += 2 * 60 * 1000;
		state.degraded = false;
		await resolveProviderModels(options(), "online-if-uncached");
		expect(state.fetches).toBe(2);
		expect(stored()).toMatchObject({ authoritative: true });
	} finally {
		await removeWithRetries(dir);
	}
});
