import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	parseModelPattern,
	resolveModelFromString,
	resolveModelOverride,
	resolveProviderModelReference,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";

// A provider with no bundled catalog, so no catalog fallback answers for it.
const PROVIDER = "index-probe";

function probeModel(id: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider: PROVIDER,
		baseUrl: "https://index-probe.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	});
}

function resolveId(id: string, models: readonly Model<Api>[]): Model<Api> | undefined {
	return resolveProviderModelReference(PROVIDER, id, models);
}

/** Builds every index over `models`: an exact hit, a miss that reaches each provider index, and the order index. */
function warmIndexes(models: Model<Api>[], hitId: string): void {
	resolveId(hitId, models);
	resolveId("probe-missing", models);
	parseModelPattern(`${PROVIDER}/${hitId}`, models);
}

// Production models are deep-frozen. The reuse tests rename a model in place only to see which index
// answers: an index built before the rename still maps the old id, an index built after it does not.

describe("model resolver indexes", () => {
	const entryPoints: [string, (models: Model<Api>[]) => Model<Api> | undefined][] = [
		["resolveProviderModelReference", models => resolveId("probe-a", models)],
		["parseModelPattern", models => parseModelPattern(`${PROVIDER}/probe-a`, models).model],
		["resolveModelFromString", models => resolveModelFromString("probe-a", models)],
		[
			"resolveModelOverride",
			models => resolveModelOverride([`${PROVIDER}/probe-a`], { getAvailable: () => models }).model,
		],
	];
	for (const [name, resolve] of entryPoints) {
		test(`${name} resolves against a frozen array of frozen models`, () => {
			const a = Object.freeze(probeModel("probe-a"));
			const b = Object.freeze(probeModel("probe-b"));
			const models = Object.freeze([b, a]) as Model<Api>[];
			expect(resolve(models)).toBe(a);
		});
	}

	test("indexing writes nothing onto the array", () => {
		const models = [probeModel("probe-a"), probeModel("probe-b")];
		warmIndexes(models, "probe-a");
		expect(Object.getOwnPropertySymbols(models)).toEqual([]);
		expect(Object.getOwnPropertyNames(models)).toEqual(["0", "1", "length"]);
	});

	test("a fresh array of the same models in the same order reuses the indexes", () => {
		const a = probeModel("probe-a");
		const b = probeModel("probe-b");
		const first = [a, b];
		expect(resolveId("probe-a", first)).toBe(a);
		a.id = "probe-a-renamed";
		// The indexes stay reachable while `first` lives, so a collection here does not lose them.
		Bun.gc(true);
		expect(resolveId("probe-a", [a, b])).toBe(a);
		expect(resolveId("probe-a", Object.freeze([a, b]))).toBe(a);
		expect(first).toHaveLength(2);
	});

	test("an array with any element changed builds new indexes", () => {
		const a = probeModel("probe-a");
		const b = probeModel("probe-b");
		const c = probeModel("probe-c");
		const first = [a, b];
		warmIndexes(first, "probe-a");
		a.id = "probe-a-renamed";
		// Control: the same elements still reach the indexes built before the rename.
		expect(resolveId("probe-a", [a, b])).toBe(a);
		for (const changed of [[a, c], [b, a], [a], [a, b, c]]) {
			expect(resolveId("probe-a", changed)).toBeUndefined();
			expect(resolveId("probe-a-renamed", changed)).toBe(a);
		}
		expect(first).toHaveLength(2);
	});

	test("a slot replaced after indexing never answers from the old index", () => {
		const before = probeModel("probe-before");
		const after = probeModel("probe-after");
		const warmed = [before];
		warmIndexes(warmed, "probe-before");
		warmed[0] = after;

		const fresh = [after];
		expect(resolveId("probe-after", fresh)).toBe(after);
		expect(resolveId("probe-before", fresh)).toBeUndefined();
		expect(parseModelPattern(`${PROVIDER}/probe-after`, fresh).model).toBe(after);

		expect(resolveId("probe-after", warmed)).toBe(after);
		expect(resolveId("probe-before", warmed)).toBeUndefined();
	});
});
