import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const GATEWAY = "https://roster-review.example.invalid/v1";
const LISTED = "claude-sonnet-4-5";
const UNLISTED = "claude-opus-4-5";

const offline = async (): Promise<Response> => {
	throw new Error("unexpected fetch");
};
const seedFetch = async (input: unknown): Promise<Response> => {
	const url = String(input);
	if (url.startsWith(GATEWAY)) return Response.json({ data: [{ id: LISTED }] });
	if (url === "https://catalog.stencil.so/models.json.zstd") return Response.json({});
	return new Response("", { status: 404 });
};

describe("a redirected provider's cached endpoint roster", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];
	afterEach(async () => {
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		await Promise.all(tempDirs.splice(0).map(tempDir => tempDir.remove().catch(() => {})));
	});

	async function setup() {
		const tempDir = TempDir.createSync("@model-registry-endpoint-roster-cold-");
		tempDirs.push(tempDir);
		const config = path.join(tempDir.path(), "models.json");
		const cacheDbPath = path.join(tempDir.path(), "models.db");
		await Bun.write(
			config,
			JSON.stringify({ providers: { anthropic: { baseUrl: GATEWAY, apiKey: "fixture-key" } } }),
		);
		const settings = Settings.isolated();
		const auth = await AuthStorage.create(":memory:");
		authStorages.push(auth);
		const make = (fetch: typeof offline | typeof seedFetch = offline) =>
			new ModelRegistry(auth, config, { settings, cacheDbPath, fetch: fetch as typeof globalThis.fetch });
		// The endpoint lists one model; the refresh writes that roster to the model cache.
		await make(seedFetch).refreshProvider("anthropic", "online");
		return make;
	}

	const anthropicIds = (registry: ModelRegistry) =>
		registry.getAvailableForProviders(new Set(["anthropic"])).map(model => model.id);

	test("the first availability read of a restarted registry offers only the listed model", async () => {
		const make = await setup();
		const restarted = make();
		expect(anthropicIds(restarted)).toEqual([LISTED]);
		expect(anthropicIds(restarted)).toEqual([LISTED]);
	});

	test("control: after a lookup has loaded the roster, the first availability read offers only the listed model", async () => {
		const make = await setup();
		const warmed = make();
		expect(warmed.find("anthropic", UNLISTED)).toBeDefined();
		expect(anthropicIds(warmed)).toEqual([LISTED]);
	});
});
