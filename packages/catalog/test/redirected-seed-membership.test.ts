/**
 * An authored seed row (Command Code's `typesafe/jev`, OpenCode Zen's `jev-1.13` and
 * `jev-1.13-free`) is bundled, kind `judge`, so the model manager's merge keeps it beside an
 * authoritative listing that prunes every chat row. At an endpoint redirected away from the
 * provider's own, the resolved roster offers such a seed only when that endpoint listed it,
 * sent under the id it listed; the provider's own endpoint serves every seed, listed or not.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type ModelManagerOptions, resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import {
	commandCodeModelManagerOptions,
	openaiModelManagerOptions,
	opencodeZenModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";

const PROXY = "https://gateway.example/v1";
const SEED_IDS = ["typesafe/jev", "jev-1.13", "jev-1.13-free"];

type Manager = (baseUrl: string | undefined, fetch: FetchImpl) => ModelManagerOptions<Api>;
const commandcode: Manager = (baseUrl, fetch) => commandCodeModelManagerOptions({ apiKey: "k", baseUrl, fetch });
const opencodeZen: Manager = (baseUrl, fetch) => opencodeZenModelManagerOptions({ apiKey: "k", baseUrl, fetch });

/** Serves `listing` as the endpoint's model list, with the shared catalog down; throws while `endpoint.down`. */
function listingFetch(listing: readonly string[], endpoint = { down: false }): FetchImpl {
	return async input => {
		if (new URL(String(input)).host === "catalog.stencil.so") return Response.json({}, { status: 503 });
		if (endpoint.down) throw new Error("endpoint down");
		return Response.json({ data: listing.map(id => ({ id })) });
	};
}

/** The seed rows `models` offers, each by the id it is sent under. */
function offeredSeeds(models: readonly Model[]): Partial<Record<string, string>> {
	return Object.fromEntries(
		models.filter(model => SEED_IDS.includes(model.id)).map(model => [model.id, model.requestModelId ?? model.id]),
	);
}

async function withCacheDb(run: (cacheDbPath: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-redirected-seeds-"));
	try {
		await run(path.join(dir, "models.db"));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("a redirected endpoint's resolved roster offers a seed only when the endpoint lists it", () => {
	test.each([
		{ name: "Command Code's typesafe/jev, unlisted", manager: commandcode, listing: ["glm-5"], expected: {} },
		{
			name: "OpenCode Zen's jev-1.13 and jev-1.13-free, unlisted",
			manager: opencodeZen,
			listing: ["glm-5"],
			expected: {},
		},
		{
			name: "Command Code's typesafe/jev, listed",
			manager: commandcode,
			listing: ["glm-5", "typesafe/jev"],
			expected: { "typesafe/jev": "typesafe/jev" },
		},
		{
			name: "OpenCode Zen's jev-1.13, listed bare",
			manager: opencodeZen,
			listing: ["glm-5", "jev-1.13"],
			expected: { "jev-1.13": "jev-1.13" },
		},
		{
			name: "OpenCode Zen's jev-1.13, listed under the provider's prefix",
			manager: opencodeZen,
			listing: ["glm-5", "opencode-zen/jev-1.13"],
			expected: { "jev-1.13": "opencode-zen/jev-1.13" },
		},
	])("$name", async ({ manager, listing, expected }) => {
		await withCacheDb(async cacheDbPath => {
			const resolved = await resolveProviderModels(
				{ ...manager(PROXY, listingFetch(listing)), cacheDbPath },
				"online",
			);
			expect(resolved.source).toBe("provider");
			expect(resolved.models.some(model => model.id === "glm-5")).toBe(true);
			expect(offeredSeeds(resolved.models)).toEqual(expected);
		});
	});

	test.each([
		{ name: "Command Code", manager: commandcode, listing: ["glm-5"], expected: {} },
		{
			name: "OpenCode Zen",
			manager: opencodeZen,
			listing: ["glm-5", "jev-1.13"],
			expected: { "jev-1.13": "jev-1.13" },
		},
	])(
		"$name's cached proxy roster keeps only the seeds the proxy listed, with the proxy down",
		async ({ manager, listing, expected }) => {
			await withCacheDb(async cacheDbPath => {
				const endpoint = { down: false };
				const options = { ...manager(PROXY, listingFetch(listing, endpoint)), cacheDbPath };
				await resolveProviderModels(options, "online");
				endpoint.down = true;
				for (const strategy of ["online", "offline"] as const) {
					const resolved = await resolveProviderModels(options, strategy);
					expect(resolved.source).toBe("cache");
					expect(offeredSeeds(resolved.models)).toEqual(expected);
				}
			});
		},
	);

	test("OpenAI's bundled Decisions judge is absent when the proxy lists neither it nor its target", async () => {
		await withCacheDb(async cacheDbPath => {
			const options = openaiModelManagerOptions({ baseUrl: PROXY, apiKey: "k", fetch: listingFetch(["gpt-4o"]) });
			const { models } = await resolveProviderModels({ ...options, cacheDbPath }, "online");
			expect(models.some(model => model.id === "gpt-4o")).toBe(true);
			expect(models.some(model => model.id === "gpt-6-luna-decisions")).toBe(false);
		});
	});

	test.each(["gpt-6-luna", "openai/gpt-6-luna"])("the listed target %s restores the Decisions judge", async target => {
		await withCacheDb(async cacheDbPath => {
			const options = {
				...openaiModelManagerOptions({ baseUrl: PROXY, apiKey: "k", fetch: listingFetch([target]) }),
				cacheDbPath,
			};
			for (const strategy of ["online", "offline"] as const) {
				const { models } = await resolveProviderModels(options, strategy);
				const judge = models.find(model => model.id === "gpt-6-luna-decisions");
				expect(judge).toMatchObject({
					kind: "judge",
					api: "openai-decisions",
					baseUrl: PROXY,
					requestModelId: target,
				});
			}
		});
	});

	test("a legacy merged snapshot cannot vouch for a proxy's bundled seed", async () => {
		await withCacheDb(async cacheDbPath => {
			const options = { ...commandcode(PROXY, listingFetch([])), cacheDbPath };
			const seed = getBundledModel("commandcode", "typesafe/jev")!;
			writeModelCache(options.cacheProviderId!, Date.now(), [seed], true, "legacy", cacheDbPath);
			const resolved = await resolveProviderModels(options, "offline");
			expect(offeredSeeds(resolved.models)).toEqual({});
		});
	});

	test.each([
		{ form: "whitespace", baseUrl: "   " },
		{ form: "empty", baseUrl: "" },
		{ form: "omitted", baseUrl: undefined },
		{ form: "canonical", baseUrl: "https://opencode.ai/zen" },
		{ form: "canonical /v1", baseUrl: "https://opencode.ai/zen/v1" },
	])("OpenCode Zen keeps vendor judges with a $form base URL", async ({ baseUrl }) => {
		await withCacheDb(async cacheDbPath => {
			const urls: string[] = [];
			const fetch: FetchImpl = async input => {
				const url = String(input);
				if (new URL(url).host === "catalog.stencil.so") return Response.json({}, { status: 503 });
				urls.push(url);
				return Response.json({ data: [{ id: "glm-5" }] });
			};
			const result = await resolveProviderModels({ ...opencodeZen(baseUrl, fetch), cacheDbPath }, "online");
			expect(urls).toEqual(["https://opencode.ai/zen/v1/models"]);
			expect(offeredSeeds(result.models)).toEqual({ "jev-1.13": "jev-1.13", "jev-1.13-free": "jev-1.13-free" });
		});
	});

	test.each([
		{ name: "Command Code", manager: commandcode, expected: { "typesafe/jev": "typesafe/jev" } },
		{
			name: "OpenCode Zen",
			manager: opencodeZen,
			expected: { "jev-1.13": "jev-1.13", "jev-1.13-free": "jev-1.13-free" },
		},
	])("$name's own endpoint offers every seed, listed or not", async ({ manager, expected }) => {
		// Control: the filter fires only at a redirected endpoint.
		await withCacheDb(async cacheDbPath => {
			const resolved = await resolveProviderModels(
				{ ...manager(undefined, listingFetch(["glm-5"])), cacheDbPath },
				"online",
			);
			expect(resolved.source).toBe("provider");
			expect(offeredSeeds(resolved.models)).toEqual(expected);
		});
	});
});
