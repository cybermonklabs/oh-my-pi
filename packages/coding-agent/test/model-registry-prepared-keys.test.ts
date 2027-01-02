import { afterEach, expect, test } from "bun:test";
import * as path from "node:path";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { testModel } from "./helpers/t-model-3";

const ANTHROPIC_API = "https://api.anthropic.com/";
const EXPIRED_LOGIN = "sk-ant-oat-expired-login";
const REFRESHED_LOGIN = "sk-ant-oat-refreshed-login";
const FOREIGN_KEY = "sk-ant-api03-foreign-key";
const GATEWAY = "https://prepared-keys.example.com";
const SOURCE = "ext://prepared-keys";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(): string {
	const dir = TempDir.createSync("@prepared-keys-");
	cleanups.push(() => dir.remove());
	return dir.path();
}

/** A registry's `authSettled()` where it exists; older builds have no re-resolution to wait for. */
async function settled(registry: ModelRegistry): Promise<void> {
	await (registry as { authSettled?: () => Promise<void> }).authSettled?.();
}

/** The key a list request sent: an API key's header, else the bearer token. */
function sentKey(request: Request): string | null {
	return request.headers.get("x-api-key") ?? request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
}

test("a key set while a pass refreshes its login is the key the pass lists with, and its list lands", async () => {
	// Rule: a selection move that preparation itself observes starts the pass under the new generation with the key
	// in force. The pass neither drops (no list until the next refresh) nor asks with the key it resolved before the
	// move (the refreshed login, which no longer holds the provider).
	const dir = tempDir();
	const auth = await AuthStorage.create(":memory:", {
		refreshOAuthCredential: async (providerId, _credentialId, credential): Promise<OAuthCredentials> => {
			// Another writer sets a runtime key while this pass's preflight refreshes the login.
			if (providerId === "anthropic") auth.keys.setRuntime("anthropic", FOREIGN_KEY);
			return { ...credential, access: REFRESHED_LOGIN, expires: Date.now() + 3_600_000 };
		},
	});
	cleanups.push(() => auth.close());
	await auth.credentials.set("anthropic", {
		type: "oauth",
		access: EXPIRED_LOGIN,
		refresh: "refresh-anthropic",
		expires: Date.now() - 60_000,
	});
	const sent: (string | null)[] = [];
	const registry = new ModelRegistry(auth, path.join(dir, "models.json"), {
		settings: Settings.isolated(),
		cacheDbPath: path.join(dir, "models.db"),
		fetch: async (input, init) => {
			const request = new Request(input, init);
			if (!request.url.startsWith(ANTHROPIC_API)) return Response.json({});
			const key = sentKey(request);
			sent.push(key);
			const id = key === FOREIGN_KEY ? "claude-listed-by-foreign-key" : "claude-listed-by-login";
			return Response.json({ data: [{ id, display_name: id }] });
		},
	});
	cleanups.push(() => registry.dispose());

	await registry.refreshProvider("anthropic", "online");
	await settled(registry);

	expect(sent).toEqual([FOREIGN_KEY]);
	expect(registry.find("anthropic", "claude-listed-by-foreign-key")).toBeDefined();
	expect(registry.find("anthropic", "claude-listed-by-login")).toBeUndefined();
}, 120_000);

test("a preparation whose key moves on every lookup ends and never lists with a stale key", async () => {
	// Rule: preparation restarts under the new generation a bounded number of times. A key source that moves on every
	// lookup must not hold the pass in preparation forever; each request it does send carries the key in force.
	const dir = tempDir();
	const auth = await AuthStorage.create(":memory:");
	cleanups.push(() => auth.close());
	auth.keys.setRuntime("anthropic", "sk-ant-api03-initial");
	let lookups = 0;
	const peek = auth.keys.peek.bind(auth.keys);
	auth.keys.peek = (async (providerId: string, options?: unknown) => {
		if (providerId === "anthropic" && lookups < 1_000) {
			lookups++;
			auth.keys.setRuntime("anthropic", `sk-ant-api03-moved-${lookups}`);
		}
		return peek(providerId, options as never);
	}) as typeof auth.keys.peek;
	const stale: (string | null)[] = [];
	const registry = new ModelRegistry(auth, path.join(dir, "models.json"), {
		settings: Settings.isolated(),
		cacheDbPath: path.join(dir, "models.db"),
		fetch: async (input, init) => {
			const request = new Request(input, init);
			if (!request.url.startsWith(ANTHROPIC_API)) return Response.json({});
			const key = sentKey(request);
			if (key !== `sk-ant-api03-moved-${lookups}`) stale.push(key);
			return Response.json({ data: [{ id: "claude-listed", display_name: "claude-listed" }] });
		},
	});
	cleanups.push(() => registry.dispose());

	await registry.refreshProvider("anthropic", "online");
	await settled(registry);

	// The pass looked its key up through `keys.peek`, so the moving source was on its path.
	expect(lookups).toBeGreaterThan(0);
	expect(lookups).toBeLessThan(1_000);
	expect(stale).toEqual([]);
}, 120_000);

test("a keyed gateway withdraws the old key's roster when its runtime key changes", async () => {
	// Rule: a gateway whose list its key names is bound only once a pass prepares it with the key it sends. A runtime
	// key change hides the old key's roster in the owner and its mirror at once, as a fresh registry under the new key
	// offers neither key's rows before its own pass. If this fails, the owner keeps serving A's rows to B.
	const dir = tempDir();
	const cache = path.join(dir, "models.db");
	const asks: (string | null)[] = [];
	const listed = (key: string) => `listed-by-${key}`;
	const make = async (mirrorOf?: ModelRegistry) => {
		const auth = mirrorOf?.authStorage ?? (await AuthStorage.create(":memory:"));
		if (!mirrorOf) cleanups.push(() => auth.close());
		const registry = new ModelRegistry(auth, path.join(dir, "models.json"), {
			settings: Settings.isolated(),
			cacheDbPath: cache,
			owner: mirrorOf,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				if (!request.url.startsWith(`${GATEWAY}/v1/pi/models`)) return new Response("", { status: 404 });
				asks.push(request.headers.get("authorization"));
				const key = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "missing";
				const spec = toPiNativeModelSpec(
					testModel({ id: listed(key), provider: "neuralwatt", baseUrl: GATEWAY, api: "openai-completions" }),
				);
				return Response.json({ models: [spec] });
			},
		});
		cleanups.push(() => registry.dispose());
		return registry;
	};
	const register = (registry: ModelRegistry, key: string) => {
		registry.authStorage.keys.setRuntime("neuralwatt", key);
		registry.registerProvider("neuralwatt", { baseUrl: GATEWAY, transport: "pi-native" }, SOURCE);
	};
	const found = (registry: ModelRegistry) =>
		["key-a", "key-b"].map(key => registry.find("neuralwatt", listed(key))?.id);

	const owner = await make();
	register(owner, "key-a");
	await owner.refreshProvider("neuralwatt", "online");
	const mirror = await make(owner);
	const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
	cleanups.push(() => subscription.unsubscribe());
	mirror.applyMirrorBatch(subscription.snapshot);
	expect(asks).toEqual(["Bearer key-a"]);
	expect(found(owner)).toEqual([listed("key-a"), undefined]);
	expect(found(mirror)).toEqual([listed("key-a"), undefined]);

	owner.authStorage.keys.setRuntime("neuralwatt", "key-b");
	await settled(owner);
	await Promise.resolve();
	const fresh = await make();
	register(fresh, "key-b");
	expect(found(fresh)).toEqual([undefined, undefined]);
	expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: found(fresh), mirror: found(fresh) });
}, 120_000);
