import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { gitLabDuoWorkflowModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/special";
import { encodeKiroOAuthRow } from "@oh-my-pi/pi-catalog/wire/kiro";
import { ModelRegistry, type ModelRegistryMirrorBatch } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { testModel } from "./helpers/t-model-3";

/** The request a fake fetch receives, from either argument form. */
function toRequest(input: Parameters<FetchImpl>[0], init: Parameters<FetchImpl>[1]): Request {
	return input instanceof Request ? new Request(input, init) : new Request(String(input), init);
}

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

/** A source of a roster plan, as `ModelRegistry.rosterPlan` gives it. */
interface PlanSource {
	kind: "extension" | "gateway" | "configured" | "endpoint" | "vendor" | "credential";
	list: string | undefined;
}

/**
 * The kinds of the sources a published roster plan names, in order. A layer from before typed plans published one scope
 * string per provider, led by its kind, so a row run against an older registry compares the same thing.
 */
function planKinds(plan: unknown): string[] | undefined {
	if (Array.isArray(plan)) return plan.map((source: { kind: string }) => source.kind);
	return typeof plan === "string" ? [plan.split(":", 1)[0]] : undefined;
}

/** A JWT-shaped Stencil login token: the account it names is `sub`, and `iat` changes on each refresh. */
const loginToken = (sub: string, iat: number) =>
	`e30.${Buffer.from(JSON.stringify({ sub, iat })).toString("base64url")}.sig`;

const notFound: FetchImpl = async () => new Response("", { status: 404 });

/** A response whose body reports when the registry has read it. */
function readableAnswer(body: unknown, read: () => void): Response {
	return new Response(
		new ReadableStream({
			pull(controller) {
				controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
				controller.close();
				read();
			},
		}),
		{ headers: { "content-type": "application/json" } },
	);
}

/** Lets `count` turns of the event loop run. */
async function turns(count: number): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** One account's listing: each model id with its context window. */
type AccountList = ReadonlyArray<readonly [id: string, contextWindow: number]>;

/** The ids the lists of `listers` give, each with its context window; the first lister's entry wins. */
function unionOf(lists: Readonly<Record<string, AccountList>>, listers: readonly string[]): Record<string, number> {
	const windows: Record<string, number> = {};
	for (const lister of listers) {
		for (const [id, window] of lists[lister] ?? []) windows[id] ??= window;
	}
	return windows;
}

/** Each of `ids` that `registry` offers for `provider`, with its context window. */
function offeredWindows(
	registry: ModelRegistry,
	provider: string,
	ids: readonly string[],
): Record<string, number | null> {
	const windows: Record<string, number | null> = {};
	for (const id of ids) {
		const model = registry.find(provider, id);
		if (model) windows[id] = model.contextWindow;
	}
	return windows;
}

/** A Codex `/codex/models` answer for `list`; no list is an account the address refuses. */
function codexAnswer(list: AccountList | undefined): Response {
	if (!list) return new Response("", { status: 401 });
	return Response.json({
		models: list.map(([slug, window]) => ({
			slug,
			display_name: slug,
			context_window: window,
			supported_in_api: true,
			input_modalities: ["text"],
		})),
	});
}

/** A Kiro model listing for `list`; no list is a request the fixture does not serve. */
function kiroAnswer(list: AccountList | undefined): Response {
	if (!list) return new Response("", { status: 404 });
	return Response.json({
		models: list.map(([modelId, maxInputTokens]) => ({
			modelId,
			modelName: modelId,
			tokenLimits: { maxInputTokens, maxOutputTokens: 8192 },
		})),
	});
}

/** A Kiro login: its id, its profile's region and the profile's name. */
type KiroLogin = readonly [loginId: string, region: string, profile: string];

const kiroArn = ([, region, profile]: KiroLogin) => `arn:aws:codewhisperer:${region}:111122223333:profile/${profile}`;

/** What the Kiro fixture answers a login's listing by: the region it asks and the profile it names. */
const kiroLister = (login: KiroLogin) => `${login[1]} ${kiroArn(login)}`;

/** The stored row fields a Kiro request key carries. */
const kiroRow = (login: KiroLogin, token = 1) => ({
	access: `${login[0]}-access-${token}`,
	region: login[1],
	accountId: login[0],
	kiroProfileArn: kiroArn(login),
});

/** A stored Kiro login. */
const kiroCredential = (login: KiroLogin, token = 1) => ({
	type: "oauth" as const,
	refresh: `${login[0]}-refresh`,
	expires: Date.now() + 3_600_000,
	...kiroRow(login, token),
});

/** The stored lists and their freshness for `provider`, under its own name and every name it prefixes. */
function storedRows(cacheDbPath: string, provider: string): unknown[] {
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const where = "provider_id = ?1 OR provider_id LIKE ?2 ORDER BY provider_id, materialization_policy";
		const lists = "SELECT provider_id, materialization_policy, updated_at, models FROM model_cache";
		return [
			...db.query(`${lists} WHERE ${where}`).all(provider, `${provider}:%`),
			...db.query(`SELECT * FROM model_cache_freshness WHERE ${where}`).all(provider, `${provider}:%`),
		];
	} finally {
		db.close();
	}
}

/** Waits for the registry's auth re-resolution; a registry without that barrier gets event-loop turns instead. */
async function authSettled(registry: ModelRegistry): Promise<void> {
	if ("authSettled" in registry && typeof registry.authSettled === "function") await registry.authSettled();
	else await turns(20);
}

/** The JSON object a request carries; any other body reads as an empty object. */
async function jsonBody(request: Request): Promise<Record<string, unknown>> {
	const body: unknown = await request.json();
	return typeof body === "object" && body !== null ? Object.fromEntries(Object.entries(body)) : {};
}

describe("ModelRegistry roster binding", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** One auth store, models file and model cache, and the registries a row builds on them. */
	async function fixture(name: string, fetch: FetchImpl = notFound) {
		const tempDir = TempDir.createSync(`@model-registry-roster-binding-${name}-`);
		cleanup.push(() => tempDir.remove().catch(() => {}));
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		cleanup.push(() => authStorage.close());
		const modelsPath = path.join(tempDir.path(), "models.json");
		const cacheDbPath = path.join(tempDir.path(), "models.db");
		const registries: ModelRegistry[] = [];
		cleanup.push(() => {
			for (const registry of registries) registry.dispose();
		});
		const make = (owner?: ModelRegistry) => {
			const registry = new ModelRegistry(authStorage, modelsPath, {
				settings: Settings.isolated(),
				cacheDbPath,
				owner,
				fetch,
			});
			registries.push(registry);
			return registry;
		};
		let apartStorage: AuthStorage | undefined;
		/**
		 * A registry on an auth store of its own over the same models file and cache: a registration in it sets no key
		 * that the row's other registries see.
		 */
		const makeApart = async () => {
			if (!apartStorage) {
				apartStorage = await AuthStorage.create(path.join(tempDir.path(), "auth-apart.db"));
				const storage = apartStorage;
				cleanup.push(() => storage.close());
			}
			const registry = new ModelRegistry(apartStorage, modelsPath, {
				settings: Settings.isolated(),
				cacheDbPath,
				fetch,
			});
			cleanup.push(() => registry.dispose());
			return registry;
		};
		/** A mirror of `owner` that applies every batch the owner sends. */
		const mirrorOf = (owner: ModelRegistry) => {
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
			cleanup.push(subscription.unsubscribe);
			mirror.applyMirrorBatch(subscription.snapshot);
			return mirror;
		};
		/** Stubs `rosterPlan` for `provider` alone, on every registry, until the row ends. */
		const stubPlan = (provider: string, plan: readonly PlanSource[]) => {
			const real = ModelRegistry.prototype.rosterPlan;
			const stub = spyOn(ModelRegistry.prototype, "rosterPlan").mockImplementation(function (
				this: ModelRegistry,
				providerId: string,
			) {
				return providerId === provider ? plan.map(source => ({ ...source })) : real.call(this, providerId);
			});
			cleanup.push(() => stub.mockRestore());
			return stub;
		};
		return { authStorage, modelsPath, cacheDbPath, tempDir, make, makeApart, mirrorOf, stubPlan };
	}

	/** Stores `id` as the only row of the list `locator` names. */
	function storeList(cacheDbPath: string, locator: string, provider: string, id: string, updatedAt = Date.now()) {
		writeModelCache(
			locator,
			updatedAt,
			[testModel({ id, provider, baseUrl: "https://opencode.ai/zen/go/v1", api: "openai-responses" })],
			true,
			"",
			cacheDbPath,
		);
	}

	// An extension's fetcher stores its list under a name its source, address and configured key give (`runtime-v3`).
	// A registration that changes only the key (`{ apiKey }` over the earlier one) keeps the fetcher, which then lists
	// with the new key, so its roster is another list: before the new key's pass the owner and its mirror offer none of
	// the old key's rows, as a registry built with the new key does, and after it each key keeps its own list. The same
	// key again moves nothing. If this regresses, the new key is offered the old key's models, and its pass writes its
	// own over the old key's list.
	test.each([
		["before the new key's pass", "before"],
		["after the new key's pass", "after"],
		["with the same key again", "same"],
	] as const)(
		"a key-only registration gives an extension's fetcher the new key's list: %s",
		async (_title, step) => {
			const fx = await fixture("key-only");
			const provider = "anthropic";
			const source = "ext://model-registry-roster-binding-key-only";
			const keys = ["key-only-one", "key-only-two"];
			const ids = keys.map(key => `${key}-listed`);
			const asked: (string | undefined)[] = [];
			const fetchDynamicModels = async (apiKey: string | undefined) => {
				asked.push(apiKey);
				return [{ ...definition, id: `${apiKey}-listed` }];
			};
			const register = (registry: ModelRegistry, apiKey: string) =>
				registry.registerProvider(
					provider,
					{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com", apiKey, fetchDynamicModels },
					source,
				);
			const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
			const owner = fx.make();
			register(owner, keys[0]);
			await owner.refreshRuntimeProviders("online");
			const mirror = fx.mirrorOf(owner);
			expect({ owner: found(owner), mirror: found(mirror) }).toEqual({
				owner: [ids[0], undefined],
				mirror: [ids[0], undefined],
			});
			const key = step === "same" ? keys[0] : keys[1];
			owner.registerProvider(provider, { apiKey: key }, source);
			if (step === "after") await owner.refreshRuntimeProviders("online");
			expect(asked).toEqual(step === "after" ? keys : [keys[0]]);
			// Oracles: registries built with each key, which read each key's stored list. Each is on an auth store of its
			// own, so its registration is no key event of the owner's.
			const built: (string | undefined)[][] = [];
			for (const apiKey of keys) {
				const fresh = await fx.makeApart();
				register(fresh, apiKey);
				built.push(found(fresh));
			}
			expect(built).toEqual([
				[ids[0], undefined],
				[undefined, step === "after" ? ids[1] : undefined],
			]);
			const expected = built[key === keys[0] ? 0 : 1];
			await Promise.resolve();
			expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: expected, mirror: expected });
		},
		120_000,
	);

	// A credential-named provider's list is named by the key a pass resolves (`resolveModelCacheProviderId`). A
	// registration that gives the built-in provider another key moves it to another list at once: the owner and its
	// mirror drop the old key's rows before any pass, and a hydration then reads what the new key reads, as a registry
	// built with the new key does. The same key again moves nothing. If this regresses, the provider keeps offering the
	// old key's models, which the new key may not serve.
	test.each([
		["with the new key's list stored", "warm"],
		["with no list stored for the new key", "cold"],
		["with the same key again", "same"],
	] as const)(
		"a key-only registration of OpenCode Go moves it to the new key's list: %s",
		async (_title, step) => {
			const fx = await fixture("opencode-key");
			const provider = "opencode-go";
			const source = "ext://model-registry-roster-binding-opencode-key";
			const keys = ["opencode-key-one", "opencode-key-two"];
			const ids = keys.map(key => `${key}-listed`);
			for (const [index, key] of keys.entries()) {
				if (step !== "cold" || index === 0) {
					storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, ids[index]);
				}
			}
			const scope = new Set([provider]);
			const register = (registry: ModelRegistry, apiKey: string) =>
				registry.registerProvider(provider, { apiKey }, source);
			const answers = (registry: ModelRegistry) => ({
				found: ids.map(id => registry.find(provider, id)?.id),
				stale: registry.getProviderDiscoveryState(provider)?.stale,
			});
			const owner = fx.make();
			register(owner, keys[0]);
			await owner.hydrateCredentialScopedModelCaches(scope);
			const mirror = fx.mirrorOf(owner);
			expect({ owner: answers(owner).found, mirror: answers(mirror).found }).toEqual({
				owner: [ids[0], undefined],
				mirror: [ids[0], undefined],
			});
			const key = step === "same" ? keys[0] : keys[1];
			// Oracle: a registry built with the key, before and after its hydration.
			const fresh = fx.make();
			register(fresh, key);
			const unhydrated = answers(fresh);
			await fresh.hydrateCredentialScopedModelCaches(scope);
			const hydrated = answers(fresh);
			if (step === "warm") expect(hydrated.found).toEqual([undefined, ids[1]]);
			if (step === "same") expect(hydrated.found).toEqual([ids[0], undefined]);
			register(owner, key);
			await Promise.resolve();
			const moved = step === "same" ? hydrated : unhydrated;
			expect({ owner: answers(owner).found, mirror: answers(mirror).found }).toEqual({
				owner: moved.found,
				mirror: moved.found,
			});
			await owner.hydrateCredentialScopedModelCaches(scope);
			await Promise.resolve();
			expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: hydrated, mirror: hydrated });
		},
		120_000,
	);

	// A key set or removed outside registration (a login, `keys.setRuntime`, `keys.removeRuntime`) changes the key a
	// credential-named provider's pass resolves, so it moves the roster as a registration does: the owner and its
	// mirror drop the old key's rows at once, and a hydration reads what the new key reads, as a registry built then
	// does. If this regresses, a session keeps offering the models of a key it no longer holds.
	test.each([
		["another key is set", "set"],
		["the key is removed", "removed"],
	] as const)(
		"a key change outside registration moves OpenCode Go's roster: %s",
		async (_title, change) => {
			const fx = await fixture("opencode-auth");
			const provider = "opencode-go";
			const keys = ["opencode-auth-one", "opencode-auth-two"];
			const ids = keys.map(key => `${key}-listed`);
			for (const [index, key] of keys.entries()) {
				storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, ids[index]);
			}
			const scope = new Set([provider]);
			const answers = (registry: ModelRegistry) => ({
				found: ids.map(id => registry.find(provider, id)?.id),
				stale: registry.getProviderDiscoveryState(provider)?.stale,
			});
			fx.authStorage.keys.setRuntime(provider, keys[0]);
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(scope);
			const mirror = fx.mirrorOf(owner);
			expect({ owner: answers(owner).found, mirror: answers(mirror).found }).toEqual({
				owner: [ids[0], undefined],
				mirror: [ids[0], undefined],
			});
			if (change === "set") fx.authStorage.keys.setRuntime(provider, keys[1]);
			else fx.authStorage.keys.removeRuntime(provider);
			// Oracle: a registry built after the change, before and after its hydration.
			const fresh = fx.make();
			const unhydrated = answers(fresh);
			await fresh.hydrateCredentialScopedModelCaches(scope);
			const hydrated = answers(fresh);
			expect(hydrated.found).toEqual([undefined, change === "set" ? ids[1] : undefined]);
			await Promise.resolve();
			expect({ owner: answers(owner).found, mirror: answers(mirror).found }).toEqual({
				owner: unhydrated.found,
				mirror: unhydrated.found,
			});
			await owner.hydrateCredentialScopedModelCaches(scope);
			await Promise.resolve();
			expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: hydrated, mirror: hydrated });
		},
		120_000,
	);

	// Stencil's gateway lists the workspace its key opens, so its list is named by the gateway's address and the account
	// or workspace the key names (`resolvePiNativeModelCacheProviderId`). A registration with another workspace's key
	// drops the previous workspace's rows, in the owner and its mirror, as a registry built with the new key offers none
	// of them; a refreshed token of the same account moves nothing. If this regresses, a session keeps offering the
	// previous workspace's models, which the new key may not open.
	test.each([
		["another workspace's key", "moved"],
		["a refreshed token of the same account", "same"],
	] as const)(
		"a Stencil gateway's key change reads the roster its key opens: %s",
		async (_title, step) => {
			const provider = "stencil";
			const gateway = "https://stencil-binding.example.invalid";
			const listed = "stencil-binding-workspace-one";
			const source = "ext://model-registry-roster-binding-stencil";
			const asked: (string | null)[] = [];
			const fx = await fixture("stencil-gateway", async (input, init) => {
				const request = toRequest(input, init);
				if (!request.url.startsWith(`${gateway}/v1/pi/models`)) return new Response("", { status: 404 });
				asked.push(request.headers.get("authorization"));
				return Response.json({
					models: [
						toPiNativeModelSpec(testModel({ id: listed, provider, baseUrl: gateway, api: "openai-completions" })),
					],
				});
			});
			const register = (registry: ModelRegistry, apiKey: string) =>
				registry.registerProvider(provider, { baseUrl: gateway, apiKey, transport: "pi-native" }, source);
			const found = (registry: ModelRegistry) => registry.find(provider, listed)?.id;
			const owner = fx.make();
			register(owner, loginToken("alice", 1));
			await owner.refreshProvider(provider, "online");
			const mirror = fx.mirrorOf(owner);
			expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: listed, mirror: listed });
			const key = step === "moved" ? loginToken("bob", 1) : loginToken("alice", 2);
			register(owner, key);
			await Promise.resolve();
			// Oracle: a registry built with the new key, after its hydration.
			const fresh = fx.make();
			register(fresh, key);
			await fresh.hydrateCredentialScopedModelCaches(new Set([provider]));
			const expected = found(fresh);
			expect(expected).toBe(step === "same" ? listed : undefined);
			expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: expected, mirror: expected });
			expect(asked).toEqual([`Bearer ${loginToken("alice", 1)}`]);
		},
		120_000,
	);

	// Direct Stencil discovery lists the workspace its login opens. After a login of another account, or a logout, the
	// owner and its mirror answer as a registry built then answers after the same reads: before any read, as one that
	// read nothing, and after the owner's own hydration, as one that hydrated. A refreshed token of the same account
	// keeps the list fresh. If this regresses, a session presents the previous workspace's list as the new login's, or
	// keeps it after logout.
	test.each([
		["a login of another account", "moved"],
		["a refreshed token of the same account", "same"],
		["a logout", "logout"],
	] as const)(
		"a Stencil login change outside registration moves its direct roster: %s",
		async (_title, change) => {
			const provider = "stencil";
			const cloud = "https://stencil-direct-binding.example.invalid";
			const listed = "zai/stencil-direct-binding-only";
			const fx = await fixture("stencil-direct", async input => {
				if (String(input instanceof Request ? input.url : input) !== `${cloud}/v1/models`) {
					return new Response("", { status: 404 });
				}
				return Response.json({ data: [{ id: listed, capabilities: ["streaming"] }] });
			});
			fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl: cloud } } }));
			const answers = (registry: ModelRegistry) => ({
				found: registry.find(provider, listed)?.id,
				stale: registry.getProviderDiscoveryState(provider)?.stale,
			});
			fx.authStorage.keys.setRuntime(provider, loginToken("alice", 1));
			const owner = fx.make();
			await owner.refreshProvider(provider, "online");
			const mirror = fx.mirrorOf(owner);
			expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({
				owner: { found: listed, stale: false },
				mirror: { found: listed, stale: false },
			});
			if (change === "logout") fx.authStorage.keys.removeRuntime(provider);
			else fx.authStorage.keys.setRuntime(provider, loginToken(change === "moved" ? "bob" : "alice", 2));
			// Oracles: registries built after the change, one that read nothing and one after its hydration.
			const unread = answers(fx.make());
			const fresh = fx.make();
			await fresh.hydrateCredentialScopedModelCaches(new Set([provider]));
			const expected = answers(fresh);
			if (change === "same") expect(expected).toEqual({ found: listed, stale: false });
			if (change === "logout") expect(expected.found).toBeUndefined();
			await authSettled(owner);
			await Promise.resolve();
			// Before any read, the owner and its mirror answer as the registry that read nothing; a refreshed token of
			// the same account keeps its fresh list.
			const before = change === "same" ? { found: listed, stale: false } : unread;
			expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: before, mirror: before });
			// After its own hydration, the owner and its mirror answer as the registry that hydrated.
			await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
			await Promise.resolve();
			expect({ owner: answers(owner), mirror: answers(mirror) }).toEqual({ owner: expected, mirror: expected });
		},
		120_000,
	);

	// A configured entry's pass answers for the generation it was asked in. A key that goes to another and back gives
	// the entry the roster it had, but a pass asked before the change is fenced by it. A refresh asked after the key
	// came back does not join the fenced pass while it waits for its answer: it asks its own request and lands what it
	// lists. If this regresses, the refresh joins the fenced pass, and the entry offers the fenced pass's list.
	test("a configured refresh after the key went to another and back asks its own request", async () => {
		const provider = "configured-return";
		const address = "https://configured-return.example.invalid/v1";
		const source = "ext://model-registry-roster-binding-configured-return";
		const oldKey = "configured-return-one";
		const keys: (string | null)[] = [];
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const fx = await fixture("configured-return", async (input, init) => {
			const request = toRequest(input, init);
			if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
			keys.push(request.headers.get("authorization"));
			const call = keys.length;
			if (call === 1) {
				entered.resolve();
				await held.promise;
			}
			return Response.json({ data: [{ id: `${provider}-listed-${call}` }], has_more: false });
		});
		fs.writeFileSync(
			fx.modelsPath,
			JSON.stringify({ providers: { [provider]: { baseUrl: address, api: "openai-completions", apiKey: oldKey } } }),
		);
		const owner = fx.make();
		const first = owner.refreshDiscoverableProviders([provider], "online");
		let second: Promise<void> | undefined;
		try {
			await Promise.race([entered.promise, first]);
			owner.registerProvider(provider, { apiKey: "configured-return-two" }, source);
			owner.registerProvider(provider, { apiKey: oldKey }, source);
			second = owner.refreshDiscoverableProviders([provider], "online");
		} finally {
			held.resolve();
		}
		await Promise.all([first, second]);
		expect(keys).toEqual([`Bearer ${oldKey}`, `Bearer ${oldKey}`]);
		expect(owner.find(provider, `${provider}-listed-2`)?.id).toBe(`${provider}-listed-2`);
	}, 120_000);

	// A pass fenced by a key that went to another and back lands nothing, also when it read its answer before the
	// change and lands after it: the entry offers no list until the refresh asked after the change lands its own. If
	// this regresses, the fenced pass lands its list under the roster it shares with the current generation.
	test("a configured pass that read its answer before the key went to another and back lands nothing", async () => {
		const provider = "configured-return-landing";
		const address = "https://configured-return-landing.example.invalid/v1";
		const source = "ext://model-registry-roster-binding-configured-return-landing";
		const oldKey = "configured-return-landing-one";
		const keys: (string | null)[] = [];
		const answered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const fx = await fixture("configured-return-landing", async (input, init) => {
			const request = toRequest(input, init);
			if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
			keys.push(request.headers.get("authorization"));
			const call = keys.length;
			const body = { data: [{ id: `${provider}-listed-${call}` }], has_more: false };
			if (call === 1) return readableAnswer(body, () => answered.resolve());
			await held.promise;
			return Response.json(body);
		});
		fs.writeFileSync(
			fx.modelsPath,
			JSON.stringify({ providers: { [provider]: { baseUrl: address, api: "openai-completions", apiKey: oldKey } } }),
		);
		const found = (registry: ModelRegistry) =>
			[1, 2].map(call => registry.find(provider, `${provider}-listed-${call}`)?.id);
		const owner = fx.make();
		const first = owner.refreshDiscoverableProviders([provider], "online");
		let second: Promise<void> | undefined;
		let between: (string | undefined)[] = [];
		try {
			await Promise.race([answered.promise, first]);
			// The old pass has read its answer and holds it until it lands.
			await turns(50);
			owner.registerProvider(provider, { apiKey: "configured-return-landing-two" }, source);
			owner.registerProvider(provider, { apiKey: oldKey }, source);
			second = owner.refreshDiscoverableProviders([provider], "online");
			await first;
			between = found(owner);
		} finally {
			held.resolve();
		}
		await second;
		expect(keys).toEqual([`Bearer ${oldKey}`, `Bearer ${oldKey}`]);
		expect({ between, after: found(owner) }).toEqual({
			between: [undefined, undefined],
			after: [undefined, `${provider}-listed-2`],
		});
	}, 120_000);

	// A pass fenced by a key that went to another and back sets nothing, its discovery state included, also when it
	// read its answer before the change: until the refresh asked after the change lands, the entry's state names none
	// of the fenced pass's models. If this regresses, the model picker and `omp models` report a list the registry
	// does not offer.
	test("a configured pass that read its answer before the key went to another and back sets no state", async () => {
		const provider = "configured-return-state";
		const address = "https://configured-return-state.example.invalid/v1";
		const source = "ext://model-registry-roster-binding-configured-return-state";
		const oldKey = "configured-return-state-one";
		let calls = 0;
		const answered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const fx = await fixture("configured-return-state", async (input, init) => {
			const request = toRequest(input, init);
			if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
			const call = ++calls;
			const body = { data: [{ id: `${provider}-listed-${call}` }], has_more: false };
			if (call === 1) return readableAnswer(body, () => answered.resolve());
			await held.promise;
			return Response.json(body);
		});
		fs.writeFileSync(
			fx.modelsPath,
			JSON.stringify({ providers: { [provider]: { baseUrl: address, api: "openai-completions", apiKey: oldKey } } }),
		);
		const owner = fx.make();
		const first = owner.refreshDiscoverableProviders([provider], "online");
		let second: Promise<void> | undefined;
		let between: readonly string[] | undefined;
		try {
			await Promise.race([answered.promise, first]);
			// The old pass has read its answer and holds it until it lands.
			await turns(50);
			owner.registerProvider(provider, { apiKey: "configured-return-state-two" }, source);
			owner.registerProvider(provider, { apiKey: oldKey }, source);
			second = owner.refreshDiscoverableProviders([provider], "online");
			await first;
			between = owner.getProviderDiscoveryState(provider)?.models;
		} finally {
			held.resolve();
		}
		await second;
		expect({
			between: between?.includes(`${provider}-listed-1`) ?? false,
			after: owner.getProviderDiscoveryState(provider)?.models,
		}).toEqual({ between: false, after: [`${provider}-listed-2`] });
	}, 120_000);

	// A forced reload (`refreshCommandCredentials`) keeps each discovered list whose inputs did not change, with its
	// state. A configured entry's key is an environment reference; when the value changed before the reload, the
	// list and state the first value's pass landed are no longer this entry's: the reload keeps neither. With the
	// same value both stay, with no request (control). If this regresses, a reload offers the old key's models, and
	// reports them as current, to the new key.
	test.each([
		["the same value", "same"],
		["another value", "moved"],
	] as const)(
		"a forced reload keeps a configured list only for the key it landed under: %s",
		async (_title, step) => {
			// A provider with a full-key helper: a keyed configured entry of a provider without one keeps no stored
			// list (decision D1(b)).
			const provider = "bifrost";
			const address = "https://configured-reload.example.invalid/v1";
			const envName = "OMP_ROSTER_BINDING_RELOAD_KEY";
			const saved = process.env[envName];
			cleanup.push(() => {
				if (saved === undefined) delete process.env[envName];
				else process.env[envName] = saved;
			});
			const keys = ["configured-reload-one", "configured-reload-two"];
			process.env[envName] = keys[0];
			let requests = 0;
			const fx = await fixture(`configured-reload-${step}`, async (input, init) => {
				const request = toRequest(input, init);
				if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
				requests++;
				const key = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
				return Response.json({ data: [{ id: `${key}-listed` }], has_more: false });
			});
			fs.writeFileSync(
				fx.modelsPath,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: address,
							api: "openai-completions",
							apiKey: envName,
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			const owner = fx.make();
			await owner.refreshDiscoverableProviders([provider], "online");
			const seen = () => ({
				rows: owner
					.getAll()
					.filter(model => model.provider === provider)
					.map(model => model.id),
				state: owner.getProviderDiscoveryState(provider)?.models ?? [],
			});
			const landed = [`${keys[0]}-listed`];
			expect(seen()).toEqual({ rows: landed, state: landed });
			requests = 0;
			if (step === "moved") process.env[envName] = keys[1];
			await owner.refresh("offline", { refreshCommandCredentials: true });
			if (step === "same") {
				expect({ ...seen(), requests }).toEqual({ rows: landed, state: landed, requests: 0 });
				return;
			}
			const after = seen();
			expect({
				rows: after.rows.includes(landed[0]),
				state: after.state.includes(landed[0]),
			}).toEqual({ rows: false, state: false });
		},
		120_000,
	);

	// A configured pass whose key moved to another after it read its answer got no answer it could land, so it does
	// not count as one: the roster refresh already due keeps its deadline and asks the list under the key in force.
	// With the same key the pass lands and moves the deadline (control). If this regresses, an endpoint roster whose
	// refresh a rejected answer moved offers the old key's list, or none, for up to thirty more minutes.
	test.each([
		["the same key", "same"],
		["another key", "moved"],
	] as const)(
		"a configured pass that read its answer before its key moved does not move the roster refresh deadline: %s",
		async (_title, step) => {
			const provider = "configured-deadline";
			const address = "https://configured-deadline.example.invalid/v1";
			const envName = "OMP_ROSTER_BINDING_DEADLINE_KEY";
			const saved = process.env[envName];
			cleanup.push(() => {
				if (saved === undefined) delete process.env[envName];
				else process.env[envName] = saved;
			});
			process.env[envName] = "configured-deadline-one";
			const keys: (string | null)[] = [];
			const answered = Promise.withResolvers<void>();
			const third = Promise.withResolvers<void>();
			const fx = await fixture(`configured-deadline-${step}`, async (input, init) => {
				const request = toRequest(input, init);
				if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
				keys.push(request.headers.get("authorization"));
				if (keys.length === 3) third.resolve();
				const body = { data: [{ id: `${provider}-listed-${keys.length}` }], has_more: false };
				return keys.length === 2 ? readableAnswer(body, () => answered.resolve()) : Response.json(body);
			});
			fs.writeFileSync(
				fx.modelsPath,
				JSON.stringify({
					providers: { [provider]: { baseUrl: address, api: "openai-completions", apiKey: envName } },
				}),
			);
			vi.useFakeTimers();
			cleanup.push(() => vi.useRealTimers());
			const owner = fx.make();
			// The first pass lands and sets the deadline thirty minutes on.
			await owner.refreshDiscoverableProviders([provider], "online");
			vi.advanceTimersByTime(20 * 60_000);
			const pass = owner.refreshDiscoverableProviders([provider], "online");
			await Promise.race([answered.promise, pass]);
			if (step === "moved") process.env[envName] = "configured-deadline-two";
			await pass;
			const askedAfter = async (ms: number) => {
				vi.advanceTimersByTime(ms);
				await Promise.race([third.promise, turns(200)]);
				await turns(20);
				return keys.slice(2);
			};
			// One second past the first deadline.
			const first = await askedAfter(10 * 60_000 + 1_000);
			if (step === "moved") {
				expect({ first }).toEqual({ first: ["Bearer configured-deadline-two"] });
				return;
			}
			// One second past the deadline the landed pass set.
			const moved = await askedAfter(20 * 60_000);
			expect({ first, moved }).toEqual({ first: [], moved: ["Bearer configured-deadline-one"] });
		},
		120_000,
	);

	// Control for the generation: two refreshes of a configured entry asked in one generation share one request, and
	// both return what it lists. If this regresses, each refresh asks again.
	test("configured refreshes asked in one generation share one request", async () => {
		const provider = "configured-shared";
		const address = "https://configured-shared.example.invalid/v1";
		const sharedKey = "configured-shared-key";
		const keys: (string | null)[] = [];
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const fx = await fixture("configured-shared", async (input, init) => {
			const request = toRequest(input, init);
			if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
			keys.push(request.headers.get("authorization"));
			entered.resolve();
			await held.promise;
			return Response.json({ data: [{ id: `${provider}-listed` }], has_more: false });
		});
		fs.writeFileSync(
			fx.modelsPath,
			JSON.stringify({
				providers: { [provider]: { baseUrl: address, api: "openai-completions", apiKey: sharedKey } },
			}),
		);
		const owner = fx.make();
		const first = owner.refreshDiscoverableProviders([provider], "online");
		let second: Promise<void> | undefined;
		try {
			await Promise.race([entered.promise, first]);
			second = owner.refreshDiscoverableProviders([provider], "online");
		} finally {
			held.resolve();
		}
		await Promise.all([first, second]);
		expect(keys).toEqual([`Bearer ${sharedKey}`]);
		expect(owner.find(provider, `${provider}-listed`)?.id).toBe(`${provider}-listed`);
	}, 120_000);

	// A hydration answers for the generation its pass started in. A credential-named provider whose key changes after
	// the pass resolved the old key, and before it read the old key's list, is fenced: a hydration asked after the
	// change does not join the fenced one, but reads the new key's list, in the owner and its mirror. If this
	// regresses, the later hydration returns what the fenced pass landed, the old key's list.
	test("a hydration asked after a key change does not join the hydration the change fenced", async () => {
		const fx = await fixture("hydration-fence");
		const provider = "opencode-go";
		const source = "ext://model-registry-roster-binding-hydration-fence";
		const keys = ["hydration-fence-one", "hydration-fence-two"];
		const ids = keys.map(key => `${key}-listed`);
		for (const [index, key] of keys.entries()) {
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, ids[index]);
		}
		const scope = new Set([provider]);
		const register = (registry: ModelRegistry, apiKey: string) =>
			registry.registerProvider(provider, { apiKey }, source);
		const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const peek = fx.authStorage.keys.peek.bind(fx.authStorage.keys);
		let holding = false;
		const resolving = spyOn(fx.authStorage.keys, "peek").mockImplementation(async (id, options) => {
			const resolved = await peek(id, options);
			if (holding && id === provider) {
				holding = false;
				entered.resolve();
				await held.promise;
			}
			return resolved;
		});
		cleanup.push(() => resolving.mockRestore());
		const owner = fx.make();
		register(owner, keys[0]);
		const mirror = fx.mirrorOf(owner);
		holding = true;
		const fenced = owner.hydrateCredentialScopedModelCaches(scope);
		let current: Promise<void> | undefined;
		try {
			await Promise.race([entered.promise, fenced]);
			register(owner, keys[1]);
			current = owner.hydrateCredentialScopedModelCaches(scope);
		} finally {
			held.resolve();
		}
		await Promise.all([fenced, current]);
		// Oracle: a registry built with the new key, after its hydration.
		const fresh = fx.make();
		register(fresh, keys[1]);
		await fresh.hydrateCredentialScopedModelCaches(scope);
		const expected = found(fresh);
		expect(expected).toEqual([undefined, ids[1]]);
		await Promise.resolve();
		expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: expected, mirror: expected });
	}, 120_000);

	// A credential-named provider whose roster an extension's fetcher lists reads the fetcher's stored list, which needs
	// no key to name. An explicit hydration reads it offline as a direct offline pass does, with no request: the model
	// view's state says the provider uses its cached list (`getProviderDiscoveryState`). If this regresses, the
	// hydrated provider has no state, and the model view shows no note for its cached list.
	test("a hydration of OpenCode Go reads its extension fetcher's stored list as an offline pass does", async () => {
		let requests = 0;
		const fx = await fixture("hydrated-fetcher", async () => {
			requests++;
			return new Response("", { status: 404 });
		});
		const provider = "opencode-go";
		const listed = "hydrated-fetcher-listed";
		const source = "ext://model-registry-roster-binding-hydrated-fetcher";
		let fetches = 0;
		const register = (registry: ModelRegistry) =>
			registry.registerProvider(
				provider,
				{
					api: "openai-responses",
					apiKey: "hydrated-fetcher-key",
					fetchDynamicModels: async () => {
						fetches++;
						return [{ ...definition, id: listed }];
					},
				},
				source,
			);
		const state = (registry: ModelRegistry) => {
			const discovery = registry.getProviderDiscoveryState(provider);
			return discovery && { status: discovery.status, source: discovery.source, models: discovery.models };
		};
		const lister = fx.make();
		register(lister);
		await lister.refreshRuntimeProviders("online");
		expect(fetches).toBe(1);
		// Oracle: a direct offline pass of the fetcher.
		const direct = fx.make();
		register(direct);
		await direct.refreshRuntimeProviders("offline");
		const expected = state(direct);
		expect(expected?.models).toEqual([listed]);
		const hydrated = fx.make();
		register(hydrated);
		await hydrated.hydrateCredentialScopedModelCaches(new Set([provider]));
		expect(state(hydrated)).toEqual(expected);
		expect({ fetches, requests }).toEqual({ fetches: 1, requests: 0 });
	}, 120_000);

	// Each registry reads a provider's stored list on its first read of that provider (`#getCachedStandardModels`), and
	// sets the state that list gives, so a mirror can read a list its owner has not read yet. A batch from an owner that
	// has landed nothing for the provider carries no state for it, so the mirror keeps the state its own read gave, as a
	// registry that reads the same list has. If this regresses, any batch drops that state, and the mirror's model view
	// loses the note for its cached list.
	test("a mirror keeps its own read's state across a batch that lands nothing for the provider", async () => {
		const fx = await fixture("mirror-own-state");
		const provider = "anthropic";
		const listed = "mirror-own-state-listed";
		const source = "ext://model-registry-roster-binding-mirror-own-state";
		fx.authStorage.keys.setRuntime(provider, "mirror-own-state-key");
		writeModelCache(
			provider,
			Date.now(),
			[testModel({ id: listed, provider, baseUrl: "https://api.anthropic.com", api: "anthropic-messages" })],
			true,
			"",
			fx.cacheDbPath,
		);
		const owner = fx.make();
		const mirror = fx.mirrorOf(owner);
		expect(mirror.find(provider, listed)?.id).toBe(listed);
		// Oracle: a registry that reads the same list.
		const fresh = fx.make();
		expect(fresh.find(provider, listed)?.id).toBe(listed);
		const expected = fresh.getProviderDiscoveryState(provider);
		expect(expected?.models).toContain(listed);
		expect(mirror.getProviderDiscoveryState(provider)).toEqual(expected);
		expect(owner.getProviderDiscoveryState(provider)).toBeUndefined();
		owner.registerProvider(
			"mirror-own-state-other",
			{ baseUrl: "https://mirror-own-state-other.example.invalid/v1" },
			source,
		);
		await Promise.resolve();
		expect(owner.getProviderDiscoveryState(provider)).toBeUndefined();
		expect(mirror.getProviderDiscoveryState(provider)).toEqual(expected);
	}, 120_000);

	// The owner publishes the plans it follows (`rosters`). A rule change moves a provider's plan only when the owner
	// next reads, lands or registers; a batch the owner sends in between, such as a command-cache notification, carries
	// no plan the owner has not followed, and the batch after the follow carries the new one. If this regresses, a
	// mirror takes a plan the owner does not read under yet, and applies the owner's layer under it.
	test("a batch sent before the owner follows a rule change publishes no plan it has not followed", async () => {
		const fx = await fixture("publish-followed");
		const provider = "anthropic";
		const address = "https://publish-followed.example.invalid/v1";
		const source = "ext://model-registry-roster-binding-publish-followed";
		const batches: ModelRegistryMirrorBatch[] = [];
		const owner = fx.make();
		owner.registerProvider(provider, { baseUrl: address, apiKey: "publish-followed-key" }, source);
		const subscription = owner.subscribeMirror(batch => batches.push(batch));
		cleanup.push(subscription.unsubscribe);
		const snapshot = subscription.snapshot.discovery;
		if (!snapshot || !("catalog" in snapshot)) throw new Error("expected the owner's full discovery layer");
		expect(planKinds(new Map(snapshot.rosters).get(provider))).toEqual(["endpoint"]);
		setRuntimeProviderRule(provider, { "endpoint-hosts": [new URL(address).hostname] });
		cleanup.push(() => setRuntimeProviderRule(provider, undefined));
		owner.invalidateCommandConfigs();
		await Promise.resolve();
		expect(batches.map(batch => batch.changes.map(change => change.kind))).toEqual([["invalidateCommands"]]);
		expect(batches[0]?.discovery?.rosters).toBeUndefined();
		owner.getAll();
		await Promise.resolve();
		expect(batches).toHaveLength(2);
		expect(planKinds(batches[1]?.discovery?.rosters?.find(([id]) => id === provider)?.[1])).toEqual(["vendor"]);
	}, 120_000);

	// A hydration reads no credential's stored list for a provider that models.json configures: the configured entry
	// lists the roster. If this regresses, a hydration offers the credential's stored models next to the configured
	// entry's, which a registry that never hydrated does not offer.
	test("a hydration reads no credential list for a configured provider", async () => {
		const fx = await fixture("hydration-configured");
		const provider = "opencode-go";
		const apiKey = "hydration-configured-key";
		const listed = "hydration-configured-listed";
		fx.authStorage.keys.setRuntime(provider, apiKey);
		storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey }), provider, listed);
		// Control: with no configured entry, the hydration reads the credential's list.
		const plain = fx.make();
		await plain.hydrateCredentialScopedModelCaches(new Set([provider]));
		expect(plain.find(provider, listed)?.id).toBe(listed);
		fs.writeFileSync(
			fx.modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						baseUrl: "https://hydration-configured.example.invalid/v1",
						api: "openai-completions",
						apiKey,
						discovery: { type: "openai-models-list" },
					},
				},
			}),
		);
		const configured = fx.make();
		await configured.hydrateCredentialScopedModelCaches(new Set([provider]));
		expect(configured.find(provider, listed)?.id).toBeUndefined();
	}, 120_000);

	// OpenCode Go's manager reads the list its key and its address name, and trims a trailing slash and `/v1` from
	// the address first. A registration of the provider's own address, then the same address spelled with a trailing
	// slash and no `/v1`, keeps the account's stored rows, in the owner and its mirror. A registration of another
	// address moves them: the owner and its mirror offer what a registry built with it offers, which is not the
	// account's list. If this regresses, the registry keeps a list the manager no longer reads, or drops one it reads.
	test.each([
		["the address spelled another way", "https://opencode.ai/inference/go/", true],
		["another address", "https://opencode-go-relay.example.invalid/v1", false],
	] as const)(
		"an OpenCode Go registration of its address moves its roster only with the list: %s",
		async (_title, address, keeps) => {
			const fx = await fixture("opencode-address");
			const provider = "opencode-go";
			const apiKey = "opencode-address-key";
			const cached = "opencode-address-cached";
			const source = "ext://model-registry-roster-binding-opencode-address";
			fx.authStorage.keys.setRuntime(provider, apiKey);
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey }), provider, cached);
			const scope = new Set([provider]);
			const found = (registry: ModelRegistry) => registry.find(provider, cached)?.id;
			const owner = fx.make();
			owner.registerProvider(provider, { baseUrl: "https://opencode.ai/inference/go/v1" }, source);
			await owner.hydrateCredentialScopedModelCaches(scope);
			const mirror = fx.mirrorOf(owner);
			// Control: the provider's own address, spelled as the default, reads the account's list.
			expect(found(owner)).toBe(cached);
			owner.registerProvider(provider, { baseUrl: address }, source);
			await owner.hydrateCredentialScopedModelCaches(scope);
			// Oracle: a registry built with the second registration, after its hydration.
			const fresh = fx.make();
			fresh.registerProvider(provider, { baseUrl: address }, source);
			await fresh.hydrateCredentialScopedModelCaches(scope);
			const expected = found(fresh);
			expect(expected).toBe(keeps ? cached : undefined);
			await Promise.resolve();
			expect({ owner: found(owner), mirror: found(mirror) }).toEqual({ owner: expected, mirror: expected });
		},
		120_000,
	);

	// GitLab Duo's manager names its stored list by the key, the address and the namespace the environment gives. One
	// configured address, with a stored list for each of two namespaces: an offline pass reads the list of the namespace
	// in force, with no request (control). An online pass still waiting for the first namespace's answer when the
	// environment moves to the second does not land: the second namespace's offline list stays, in the owner and its
	// mirror. If this regresses, a late answer for the namespace the user left replaces the namespace in force.
	test.each([
		["the same namespace", "same"],
		["a namespace change while the first namespace's answer is held", "moved"],
	] as const)(
		"a GitLab Duo list follows the namespace in force: %s",
		async (_title, step) => {
			const provider = "gitlab-duo-agent";
			const baseUrl = "https://gitlab.example.invalid";
			const apiKey = "gitlab-namespace-key";
			const namespaces = ["gitlab-namespace-one", "gitlab-namespace-two"];
			const ids = namespaces.map(namespace => `${namespace}-listed`);
			const names = ["GITLAB_DUO_NAMESPACE_ID", "GITLAB_DUO_PROJECT_ID", "GITLAB_DUO_PROJECT_PATH"] as const;
			const saved = names.map(name => Bun.env[name]);
			cleanup.push(() => {
				for (const [index, name] of names.entries()) {
					const value = saved[index];
					if (value === undefined) delete Bun.env[name];
					else Bun.env[name] = value;
				}
			});
			for (const name of names) delete Bun.env[name];
			const held = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			const asked: string[] = [];
			const fx = await fixture(`gitlab-namespace-${step}`, async (input, init) => {
				const request = toRequest(input, init);
				if (request.url !== `${baseUrl}/api/graphql`) return new Response("", { status: 404 });
				const { variables } = await jsonBody(request);
				const named = typeof variables === "object" && variables !== null && "rootNamespaceId" in variables;
				const namespace = named ? String(variables.rootNamespaceId) : "";
				asked.push(namespace);
				if (namespace === namespaces[0]) {
					reached.resolve();
					await held.promise;
				}
				const model = { name: `${namespace}-listed`, ref: `${namespace}-listed` };
				return Response.json({ data: { aiChatAvailableModels: { selectableModels: [model] } } });
			});
			fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl } } }));
			fx.authStorage.keys.setRuntime(provider, apiKey);
			// The manager takes the configured address once the registry has composed its catalog, and none before.
			const addresses = [...new Set([undefined, baseUrl, fx.make().getProviderBaseUrl(provider)])];
			for (const [index, namespace] of namespaces.entries()) {
				Bun.env.GITLAB_DUO_NAMESPACE_ID = namespace;
				for (const address of addresses) {
					const locator = gitLabDuoWorkflowModelManagerOptions({ apiKey, baseUrl: address }).cacheProviderId;
					if (!locator) throw new Error("GitLab Duo names no stored list for a key");
					writeModelCache(
						locator,
						Date.now(),
						[testModel({ id: ids[index], provider, baseUrl, api: "gitlab-duo-agent" })],
						true,
						"",
						fx.cacheDbPath,
					);
				}
			}
			const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
			Bun.env.GITLAB_DUO_NAMESPACE_ID = namespaces[0];
			if (step === "same") held.resolve();
			const owner = fx.make();
			const mirror = fx.mirrorOf(owner);
			await owner.refreshProvider(provider, "offline");
			await turns(2);
			// Control: the namespace in force reads its own stored list, with no request.
			expect({ owner: found(owner), mirror: found(mirror), asked }).toEqual({
				owner: [ids[0], undefined],
				mirror: [ids[0], undefined],
				asked: [],
			});
			if (step === "same") return;
			const online = owner.refreshProvider(provider, "online");
			await reached.promise;
			Bun.env.GITLAB_DUO_NAMESPACE_ID = namespaces[1];
			const offline = owner.refreshProvider(provider, "offline");
			const landed = await Promise.race([offline.then(() => true), turns(200).then(() => false)]);
			await turns(2);
			const beforeRelease = { owner: found(owner), mirror: found(mirror) };
			held.resolve();
			await Promise.allSettled([online, offline]);
			await turns(2);
			const second = [undefined, ids[1]];
			expect({ landed, beforeRelease, afterRelease: { owner: found(owner), mirror: found(mirror) } }).toEqual({
				landed: true,
				beforeRelease: { owner: second, mirror: second },
				afterRelease: { owner: second, mirror: second },
			});
		},
		120_000,
	);

	// Codex lists each stored ChatGPT account and unions the lists; for an id two accounts list, the first account's
	// entry wins. The roster belongs to that ordered set of accounts and its address. When the set moves (another
	// account replaces the first, a second joins, the first leaves, the two swap order) or a configured key at another
	// address replaces the login, the owner, a mirror made before the move and one made after it offer none of the old
	// union before the new pass, and after it exactly the new union. The same account with a refreshed token keeps its
	// rows with no request (control). If this regresses, a user who switches accounts is offered models, or a context
	// window, that only the other account has.
	test.each([
		["another account replaces the first", "replace"],
		["a second account joins", "join"],
		["the first account leaves", "leave"],
		["the first account signs in again after the second, so the two swap order", "swap"],
		["a configured key at another address replaces the login", "route"],
		["the same account with a refreshed token", "same"],
	] as const)(
		"a Codex roster follows the ordered accounts that list it: %s",
		async (_title, step) => {
			const provider = "openai-codex";
			const relay = "https://codex-relay.example.invalid/backend-api";
			const lists: Record<string, AccountList> = {
				"codex-account-a": [
					["codex-a-only", 272_000],
					["codex-shared", 200_000],
				],
				"codex-account-b": [
					["codex-b-only", 272_000],
					["codex-shared", 100_000],
				],
				relay: [["codex-relay-only", 272_000]],
			};
			let requests = 0;
			// An account that joins the pool starts a relist of its own; its request waits here so that the old union's
			// withdrawal is seen before any list of the new set can land.
			const held = Promise.withResolvers<void>();
			let holding = false;
			const fx = await fixture(`codex-cohort-${step}`, async (input, init) => {
				const request = toRequest(input, init);
				if (!new URL(request.url).pathname.endsWith("/codex/models")) return new Response("", { status: 404 });
				requests++;
				if (holding) await held.promise;
				const lister = request.url.startsWith(relay) ? "relay" : (request.headers.get("chatgpt-account-id") ?? "");
				return codexAnswer(lists[lister]);
			});
			const account = (accountId: string, token = 1) => ({
				type: "oauth" as const,
				access: `${accountId}-access-${token}`,
				refresh: `${accountId}-refresh`,
				expires: Date.now() + 3_600_000,
				accountId,
			});
			const [a, b] = ["codex-account-a", "codex-account-b"];
			const first = step === "leave" || step === "swap" ? [a, b] : [a];
			const next = { replace: [b], join: [a, b], leave: [b], swap: [b, a], route: ["relay"], same: [a] }[step];
			const ids = Object.keys(unionOf(lists, Object.keys(lists)));
			if (step === "route") {
				fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl: relay } } }));
			}
			await fx.authStorage.credentials.set(
				provider,
				first.map(id => account(id)),
			);
			const owner = fx.make();
			const mirror = fx.mirrorOf(owner);
			await owner.refreshProvider(provider, "online");
			await turns(2);
			const offered = (registry: ModelRegistry) => offeredWindows(registry, provider, ids);
			// Control: the first set's pass landed its union, in the owner and its mirror.
			expect({ owner: offered(owner), mirror: offered(mirror) }).toEqual({
				owner: unionOf(lists, first),
				mirror: unionOf(lists, first),
			});
			requests = 0;
			holding = true;
			if (step === "route") {
				await fx.authStorage.credentials.remove(provider);
				fx.authStorage.keys.setConfig(provider, "codex-relay-key");
			} else if (step === "swap") {
				// The auth store keeps accounts in the order it first stored them: a reorder of the same accounts keeps
				// theirs, so the first account goes behind the second by leaving and signing in again.
				await fx.authStorage.credentials.set(provider, [account(b, 2)]);
				await fx.authStorage.credentials.set(provider, [account(b, 2), account(a, 2)]);
			} else {
				await fx.authStorage.credentials.set(
					provider,
					next.map(id => account(id, 2)),
				);
			}
			await authSettled(owner);
			const late = fx.mirrorOf(owner);
			await turns(2);
			const seen = () => ({ owner: offered(owner), mirror: offered(mirror), late: offered(late) });
			if (step === "same") {
				const kept = unionOf(lists, first);
				expect({ ...seen(), requests }).toEqual({ owner: kept, mirror: kept, late: kept, requests: 0 });
				return;
			}
			// Before the new set's pass: nothing of the old union, in the owner and both mirrors.
			expect(seen()).toEqual({ owner: {}, mirror: {}, late: {} });
			held.resolve();
			await owner.refreshProvider(provider, "online");
			await turns(2);
			const expected = unionOf(lists, next);
			expect(seen()).toEqual({ owner: expected, mirror: expected, late: expected });
			// Oracle: a registry built now offers the same union after its own pass.
			const fresh = fx.make();
			await fresh.refreshProvider(provider, "online");
			await turns(2);
			expect(offered(fresh)).toEqual(expected);
		},
		120_000,
	);

	// An account that joins a Codex pool whose roster landed moves the roster to the new ordered set: the old union is
	// withdrawn, and the registry then lists the new set on its own, so the account's models and tiers reach the
	// session with no explicit refresh. An account that leaves starts no list request: the accounts that remain were
	// listed already, and the next pass lists them again. If this regresses, a newly pooled account stays untagged
	// until a restart or an explicit refresh, the old union shows while the relist runs, or each logout asks the
	// endpoint again.
	test.each([
		["a second account joins", "join"],
		["the first account leaves", "leave"],
	] as const)(
		"a Codex pool change lists the new set on its own only when an account joins: %s",
		async (_title, step) => {
			const provider = "openai-codex";
			const lists: Record<string, AccountList> = {
				"codex-account-a": [
					["codex-a-only", 272_000],
					["codex-shared", 200_000],
				],
				"codex-account-b": [
					["codex-b-only", 272_000],
					["codex-shared", 100_000],
				],
			};
			let requests = 0;
			// The relist's request waits here until the withdrawal has been checked.
			const held = Promise.withResolvers<void>();
			let holding = false;
			const fx = await fixture(`codex-relist-${step}`, async (input, init) => {
				const request = toRequest(input, init);
				if (!new URL(request.url).pathname.endsWith("/codex/models")) return new Response("", { status: 404 });
				requests++;
				if (holding) await held.promise;
				return codexAnswer(lists[request.headers.get("chatgpt-account-id") ?? ""]);
			});
			const account = (accountId: string, token = 1) => ({
				type: "oauth" as const,
				access: `${accountId}-access-${token}`,
				refresh: `${accountId}-refresh`,
				expires: Date.now() + 3_600_000,
				accountId,
			});
			const [a, b] = ["codex-account-a", "codex-account-b"];
			const first = step === "join" ? [a] : [a, b];
			const next = step === "join" ? [a, b] : [b];
			const ids = Object.keys(unionOf(lists, Object.keys(lists)));
			await fx.authStorage.credentials.set(
				provider,
				first.map(id => account(id)),
			);
			const owner = fx.make();
			const mirror = fx.mirrorOf(owner);
			await owner.refreshProvider(provider, "online");
			await turns(2);
			const offered = (registry: ModelRegistry) => offeredWindows(registry, provider, ids);
			// Control: the first set's pass landed its union.
			expect(offered(owner)).toEqual(unionOf(lists, first));
			requests = 0;
			holding = true;
			await fx.authStorage.credentials.set(
				provider,
				next.map(id => account(id, 2)),
			);
			await authSettled(owner);
			await turns(2);
			// The old union is withdrawn before any list of the new set lands, in the owner and its mirror.
			expect({ owner: offered(owner), mirror: offered(mirror) }).toEqual({ owner: {}, mirror: {} });
			holding = false;
			held.resolve();
			const until = async (done: () => boolean) => {
				for (let turn = 0; turn < 200 && !done(); turn++) await turns(1);
			};
			if (step === "leave") {
				await until(() => requests > 0);
				expect({ owner: offered(owner), mirror: offered(mirror), requests }).toEqual({
					owner: {},
					mirror: {},
					requests: 0,
				});
				return;
			}
			const expected = unionOf(lists, next);
			await until(() => Object.keys(offered(owner)).length > 0);
			await turns(2);
			expect({ owner: offered(owner), mirror: offered(mirror) }).toEqual({ owner: expected, mirror: expected });
			// Oracle: a registry built now offers the same union after its own pass.
			const fresh = fx.make();
			await fresh.refreshProvider(provider, "online");
			await turns(2);
			expect(offered(fresh)).toEqual(expected);
		},
		120_000,
	);

	// Kiro lists each stored login in its profile's region and unions the lists; for an id two logins list, the first
	// login's entry wins. The roster belongs to that ordered set of logins with their profiles and regions. When the
	// first login leaves, or the second login's profile or region changes, the owner and its mirrors offer none of the
	// old union before the new pass, and after it exactly the new union. The same logins with refreshed tokens keep
	// their rows with no request (control). If this regresses, a user is offered models, or a context window, from a
	// login or profile they no longer use.
	test.each([
		["the first login leaves", "leave"],
		["the second login's profile changes", "profile"],
		["the second login's region changes", "region"],
		["the same logins with refreshed tokens", "same"],
	] as const)(
		"a Kiro roster follows the ordered logins, profiles and regions that list it: %s",
		async (_title, step) => {
			const provider = "kiro";
			const one: KiroLogin = ["kiro-login-one", "us-east-1", "profile-one"];
			const two: KiroLogin = ["kiro-login-two", "eu-central-1", "profile-two"];
			const three: KiroLogin = ["kiro-login-two", "eu-central-1", "profile-three"];
			const east: KiroLogin = ["kiro-login-two", "us-east-1", "profile-two"];
			const lists: Record<string, AccountList> = {
				[kiroLister(one)]: [
					["kiro-one-only", 200_000],
					["kiro-shared", 200_000],
				],
				[kiroLister(two)]: [
					["kiro-two-only", 160_000],
					["kiro-shared", 100_000],
				],
				[kiroLister(three)]: [
					["kiro-three-only", 160_000],
					["kiro-shared", 90_000],
				],
				[kiroLister(east)]: [
					["kiro-east-only", 160_000],
					["kiro-shared", 80_000],
				],
			};
			let requests = 0;
			// A login that joins the pool starts a relist of its own; its request waits until the withdrawal is seen.
			const held = Promise.withResolvers<void>();
			let holding = false;
			const fx = await fixture(`kiro-cohort-${step}`, async (input, init) => {
				const request = toRequest(input, init);
				const region = /^https:\/\/management\.([a-z0-9-]+)\.kiro\.dev\/$/.exec(request.url)?.[1];
				if (!region || request.method !== "POST") return new Response("", { status: 404 });
				requests++;
				if (holding) await held.promise;
				const { profileArn } = await jsonBody(request);
				return kiroAnswer(lists[`${region} ${String(profileArn ?? "")}`]);
			});
			const first = [one, two];
			const next = { leave: [two], profile: [one, three], region: [one, east], same: [one, two] }[step];
			const ids = Object.keys(unionOf(lists, Object.keys(lists)));
			await fx.authStorage.credentials.set(
				provider,
				first.map(login => kiroCredential(login)),
			);
			const owner = fx.make();
			const mirror = fx.mirrorOf(owner);
			await owner.refreshProvider(provider, "online");
			await turns(2);
			const offered = (registry: ModelRegistry) => offeredWindows(registry, provider, ids);
			const union = (logins: readonly KiroLogin[]) => unionOf(lists, logins.map(kiroLister));
			// Control: the first set's pass landed its union, in the owner and its mirror.
			expect({ owner: offered(owner), mirror: offered(mirror) }).toEqual({
				owner: union(first),
				mirror: union(first),
			});
			requests = 0;
			holding = true;
			await fx.authStorage.credentials.set(
				provider,
				next.map(login => kiroCredential(login, 2)),
			);
			await authSettled(owner);
			const late = fx.mirrorOf(owner);
			await turns(2);
			const seen = () => ({ owner: offered(owner), mirror: offered(mirror), late: offered(late) });
			if (step === "same") {
				const kept = union(first);
				expect({ ...seen(), requests }).toEqual({ owner: kept, mirror: kept, late: kept, requests: 0 });
				return;
			}
			// Before the new set's pass: nothing of the old union, in the owner and both mirrors.
			expect(seen()).toEqual({ owner: {}, mirror: {}, late: {} });
			held.resolve();
			await owner.refreshProvider(provider, "online");
			await turns(2);
			const expected = union(next);
			expect(seen()).toEqual({ owner: expected, mirror: expected, late: expected });
		},
		120_000,
	);

	// Codex and Kiro keep no stored list: a stored union cannot say which account gave an id's entry. A union an earlier
	// version stored, under the provider's name and under its manager's name, where the account that gave the shared
	// id's entry is gone and the remaining account is still tagged: a registry built afresh offers none of it, and its
	// own pass offers exactly what the remaining account lists. That pass writes nothing to the stored lists. If this
	// regresses, a fresh start offers a removed account's models and context windows.
	test.each([
		["Codex, the offered models", "openai-codex", "offered"],
		["Codex, the stored lists", "openai-codex", "stored"],
		["Kiro, the offered models", "kiro", "offered"],
		["Kiro, the stored lists", "kiro", "stored"],
	] as const)(
		"a stored account union is neither read nor written: %s",
		async (_title, provider, aspect) => {
			const codex = provider === "openai-codex";
			const removed = codex ? "codex-account-gone" : "kiro-login-gone";
			const remainingLogin: KiroLogin = ["kiro-login-two", "eu-central-1", "profile-two"];
			const remaining = codex ? "codex-account-b" : remainingLogin[0];
			const list: AccountList = [
				[`${provider}-kept-only`, 160_000],
				[`${provider}-shared`, 100_000],
			];
			const fx = await fixture(`account-union-${provider}-${aspect}`, async (input, init) => {
				const request = toRequest(input, init);
				if (codex) {
					const listed = new URL(request.url).pathname.endsWith("/codex/models");
					const mine = request.headers.get("chatgpt-account-id") === remaining;
					return listed && mine ? codexAnswer(list) : new Response("", { status: 404 });
				}
				const management = /^https:\/\/management\.eu-central-1\.kiro\.dev\/$/.test(request.url);
				if (!management || request.method !== "POST") return new Response("", { status: 404 });
				const { profileArn } = await jsonBody(request);
				return profileArn === kiroArn(remainingLogin) ? kiroAnswer(list) : new Response("", { status: 404 });
			});
			if (codex) {
				const credential = {
					type: "oauth" as const,
					access: `${remaining}-access`,
					refresh: `${remaining}-refresh`,
					expires: Date.now() + 3_600_000,
					accountId: remaining,
				};
				await fx.authStorage.credentials.set(provider, credential);
			} else {
				await fx.authStorage.credentials.set(provider, kiroCredential(remainingLogin));
			}
			const api = codex ? "openai-codex-responses" : "kiro-api";
			const baseUrl = codex ? "https://chatgpt.com/backend-api" : "https://runtime.eu-central-1.kiro.dev/";
			const stale = [
				testModel({
					id: `${provider}-gone-only`,
					provider,
					api,
					baseUrl,
					contextWindow: 200_000,
					accountAccess: { [removed]: {} },
				}),
				testModel({
					id: `${provider}-shared`,
					provider,
					api,
					baseUrl,
					contextWindow: 200_000,
					accountAccess: { [removed]: {}, [remaining]: {} },
				}),
			];
			const kiroKey = codex ? undefined : encodeKiroOAuthRow(kiroRow(remainingLogin));
			const locators = [...new Set([provider, resolveModelCacheProviderId(provider, { apiKey: kiroKey })])];
			for (const locator of locators) writeModelCache(locator, Date.now() - 1000, stale, true, "", fx.cacheDbPath);
			const ids = [`${provider}-gone-only`, `${provider}-kept-only`, `${provider}-shared`];
			const fresh = fx.make();
			if (aspect === "offered") {
				const cold = offeredWindows(fresh, provider, ids);
				await fresh.refreshProvider(provider, "online");
				await turns(2);
				expect({ cold, afterPass: offeredWindows(fresh, provider, ids) }).toEqual({
					cold: {},
					afterPass: unionOf({ kept: list }, ["kept"]),
				});
				return;
			}
			const before = storedRows(fx.cacheDbPath, provider);
			await fresh.refreshProvider(provider, "online");
			await turns(5);
			// Control: the pass listed the remaining account's models.
			expect(offeredWindows(fresh, provider, ids)).toEqual(unionOf({ kept: list }, ["kept"]));
			expect(storedRows(fx.cacheDbPath, provider)).toEqual(before);
		},
		120_000,
	);

	// A configured entry's pass is bound to the key it prepared with, for every page of its list. An entry that names
	// Anthropic's protocol reads a list of several pages; its key is an environment reference. The value changes after
	// the first page, and the address then refuses the first key: the pass may send the first key again or stop, but
	// it never sends the second key, and lands nothing of the second key's list. With the same value the pass reads
	// both pages (control). If this regresses, a list answered for one key lands as another key's roster.
	test.each([
		["the value changes after the first page", "moved"],
		["the same value", "unchanged"],
	] as const)(
		"a configured paged list sends only the key its pass prepared with: %s",
		async (_title, step) => {
			const provider = "paged-vendor";
			const address = "https://paged-vendor.example.invalid";
			const envName = "OMP_ROSTER_BINDING_PAGED_KEY";
			const saved = process.env[envName];
			cleanup.push(() => {
				if (saved === undefined) delete process.env[envName];
				else process.env[envName] = saved;
			});
			const keys = ["paged-key-one", "paged-key-two"];
			process.env[envName] = keys[0];
			const sent: string[] = [];
			const fx = await fixture(`paged-${step}`, async (input, init) => {
				const request = toRequest(input, init);
				const url = new URL(request.url);
				if (`${url.origin}${url.pathname}` !== `${address}/v1/models`) return new Response("", { status: 404 });
				const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "");
				const key = request.headers.get("x-api-key") ?? bearer ?? "";
				sent.push(key);
				if (url.searchParams.get("after_id") === null) {
					if (step === "moved") process.env[envName] = keys[1];
					const id = `${key}-page-one`;
					return Response.json({ data: [{ id, type: "model", display_name: id }], has_more: true, last_id: id });
				}
				if (step === "moved" && key === keys[0]) return new Response("", { status: 401 });
				const id = `${key}-page-two`;
				return Response.json({ data: [{ id, type: "model", display_name: id }], has_more: false, last_id: id });
			});
			fs.writeFileSync(
				fx.modelsPath,
				JSON.stringify({
					providers: { [provider]: { baseUrl: address, api: "anthropic-messages", apiKey: envName } },
				}),
			);
			const owner = fx.make();
			await owner.refreshDiscoverableProviders([provider], "online");
			const rows = owner
				.getAll()
				.filter(model => model.provider === provider)
				.map(model => model.id)
				.sort();
			if (step === "unchanged") {
				// Control: one key for both pages, and both pages land.
				expect({ sent, rows }).toEqual({
					sent: [keys[0], keys[0]],
					rows: [`${keys[0]}-page-one`, `${keys[0]}-page-two`],
				});
				return;
			}
			expect({
				sentSecond: sent.includes(keys[1]),
				secondRows: rows.filter(id => id.startsWith(keys[1])),
			}).toEqual({ sentSecond: false, secondRows: [] });
		},
		120_000,
	);

	// A configured pass prepares with the key in force when it starts. After a pass for the first key landed, the key's
	// environment value changes with no other signal; the next pass finds the second key in its preparation and runs
	// for it: the second key's list lands, and none of the first key's rows stay. The same value reads the first key's
	// list again (control). If this regresses, a pass that found a new key drops its own answer and the old key's
	// models stay offered.
	test.each([
		["another value", "moved"],
		["the same value", "unchanged"],
	] as const)(
		"a configured pass that finds another key in its preparation lands that key's list: %s",
		async (_title, step) => {
			const provider = "preflight-configured";
			const address = "https://preflight-configured.example.invalid/v1";
			const envName = "OMP_ROSTER_BINDING_PREFLIGHT_KEY";
			const saved = process.env[envName];
			cleanup.push(() => {
				if (saved === undefined) delete process.env[envName];
				else process.env[envName] = saved;
			});
			const keys = ["preflight-key-one", "preflight-key-two"];
			process.env[envName] = keys[0];
			const fx = await fixture(`preflight-${step}`, async (input, init) => {
				const request = toRequest(input, init);
				if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
				const key = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
				return Response.json({ data: [{ id: `${key}-listed` }], has_more: false });
			});
			fs.writeFileSync(
				fx.modelsPath,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: address,
							api: "openai-completions",
							apiKey: envName,
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			const owner = fx.make();
			await owner.refreshDiscoverableProviders([provider], "online");
			const rows = () =>
				owner
					.getAll()
					.filter(model => model.provider === provider)
					.map(model => model.id);
			expect(rows()).toEqual([`${keys[0]}-listed`]);
			if (step === "moved") process.env[envName] = keys[1];
			await owner.refreshDiscoverableProviders([provider], "online");
			expect(rows()).toEqual([`${step === "moved" ? keys[1] : keys[0]}-listed`]);
		},
		120_000,
	);

	describe("a key reference whose value changes", () => {
		const envName = "OMP_ROSTER_BINDING_TEST_KEY";
		const saved = process.env[envName];
		afterEach(() => {
			if (saved === undefined) delete process.env[envName];
			else process.env[envName] = saved;
		});

		/** The extension's fetcher at anthropic's address, whose key is `apiKey` and which lists `<key>-listed`. */
		function fetcher(asked: (string | undefined)[]) {
			const fetchDynamicModels = async (apiKey: string | undefined) => {
				asked.push(apiKey);
				return [{ ...definition, id: `${apiKey}-listed` }];
			};
			return (registry: ModelRegistry, apiKey: string) =>
				registry.registerProvider(
					"anthropic",
					{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com", apiKey, fetchDynamicModels },
					"ext://model-registry-roster-binding-key-reference",
				);
		}

		// An extension's fetcher whose key is an env name is bound to the value the name resolves to. Another value
		// of the env is another key: a registry built after the value changed offers none of the old value's rows, and
		// its pass lands the new value's list. An unchanged value, registered again, keeps the landed list with no
		// request (control). The fetcher has no helper that scopes a stored list by the key, so nothing is read back
		// after a restart (the storage rows check that). If this regresses, a key changed in the environment is
		// offered the previous key's models.
		test.each([
			["the env value changed", "changed"],
			["the env value unchanged", "unchanged"],
		] as const)(
			"an env key reference names the fetcher's roster by its value: %s",
			async (_title, step) => {
				const fx = await fixture("env-reference");
				const asked: (string | undefined)[] = [];
				const register = fetcher(asked);
				const values = ["env-value-one", "env-value-two"];
				const ids = values.map(value => `${value}-listed`);
				const found = (registry: ModelRegistry) => ids.map(id => registry.find("anthropic", id)?.id);
				process.env[envName] = values[0];
				const lister = fx.make();
				register(lister, envName);
				await lister.refreshRuntimeProviders("online");
				expect(asked).toEqual([values[0]]);
				if (step === "unchanged") {
					register(lister, envName);
					await Promise.resolve();
					expect(found(lister)).toEqual([ids[0], undefined]);
					expect(asked).toEqual([values[0]]);
					return;
				}
				process.env[envName] = values[1];
				const restarted = fx.make();
				register(restarted, envName);
				expect(found(restarted)).toEqual([undefined, undefined]);
				await restarted.refreshRuntimeProviders("online");
				expect(asked).toEqual(values);
				expect(found(restarted)).toEqual([undefined, ids[1]]);
			},
			120_000,
		);

		// A `!command` key binds the fetcher to the command's output. When the command prints another key, re-minting it
		// (`refreshCommandCredentials`) gives the fetcher another roster: the pass lands the new key's list alone. The
		// first key, printed again, is asked again: no list stored under another output stands in for it. If this
		// regresses, the new key's pass writes over the old key's list, and the old key, printed again, is offered the
		// new key's models.
		test("a command key reference names the fetcher's roster by its output", async () => {
			const fx = await fixture("command-reference");
			const asked: (string | undefined)[] = [];
			const register = fetcher(asked);
			const keyFile = path.join(fx.tempDir.path(), "key.txt");
			const script = `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(keyFile)}, "utf8"))`;
			const command = `!"${process.execPath}" -e '${script}'`;
			const values = ["command-value-one", "command-value-two"];
			const ids = values.map(value => `${value}-listed`);
			const found = (registry: ModelRegistry) => ids.map(id => registry.find("anthropic", id)?.id);
			fs.writeFileSync(keyFile, values[0]);
			const owner = fx.make();
			register(owner, command);
			await owner.refreshRuntimeProviders("online");
			expect(asked).toEqual([values[0]]);
			expect(found(owner)).toEqual([ids[0], undefined]);
			fs.writeFileSync(keyFile, values[1]);
			await owner.refreshProvider("anthropic", "online", { refreshCommandCredentials: true });
			expect(asked).toEqual(values);
			expect(found(owner)).toEqual([undefined, ids[1]]);
			// The first key, printed again, is asked again and lands its own list.
			fs.writeFileSync(keyFile, values[0]);
			await owner.refreshProvider("anthropic", "online-if-uncached", { refreshCommandCredentials: true });
			expect(asked).toEqual([...values, values[0]]);
			expect(found(owner)).toEqual([ids[0], undefined]);
		}, 120_000);
	});

	describe("the consumers of the roster resolver", () => {
		// The configured layer reads each entry's stored list from the entry's plan (`rosterPlan`), the list its pass
		// writes. A stub that names another list for the entry makes the startup read take that list; with the stub
		// removed it takes the real plan's list. If this regresses, the startup read names the list itself and can read
		// another list than the one the entry's pass writes.
		test("the configured startup read takes the list the roster plan names", async () => {
			const provider = "resolver-configured";
			const address = "https://resolver-configured.example.invalid/v1";
			const ids = ["resolver-configured-real", "resolver-configured-stubbed"];
			const fx = await fixture("resolver-configured", async (input, init) =>
				toRequest(input, init).url.startsWith(`${address}/models`)
					? Response.json({ data: [{ id: ids[0] }], has_more: false })
					: new Response("", { status: 404 }),
			);
			fs.writeFileSync(
				fx.modelsPath,
				JSON.stringify({
					providers: {
						// Keyless: a keyed entry of a provider without a full-key helper keeps no stored list
						// (decision D1(b)).
						[provider]: {
							baseUrl: address,
							api: "openai-completions",
							auth: "none",
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			const stubbedList = "resolver-configured-stubbed-list";
			const lister = fx.make();
			await lister.refreshDiscoverableProviders([provider], "online");
			writeModelCache(
				stubbedList,
				Date.now(),
				[testModel({ id: ids[1], provider, baseUrl: address, api: "openai-completions" })],
				true,
				"",
				fx.cacheDbPath,
			);
			const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
			// Control: without the stub, the startup read takes the real plan's list.
			const real = fx.make();
			expect(real.rosterPlan(provider).map(source => source.kind)).toEqual(["configured"]);
			expect(found(real)).toEqual([ids[0], undefined]);
			fx.stubPlan(provider, [{ kind: "configured", list: stubbedList }]);
			expect(found(fx.make())).toEqual([undefined, ids[1]]);
		}, 120_000);

		// The startup read gives a stored list authority by the kind of the source the plan reads it from: a redirected
		// endpoint's list stands however old (`retainedRoster`), any other only while fresh. A stub that names
		// anthropic's list as an endpoint's makes an old list prune the bundled catalog; with the stub removed the old
		// list prunes nothing. If this regresses, the startup read takes the kind from another test than the plan's.
		test("the startup read takes a stored list's authority from the roster plan", async () => {
			const fx = await fixture("resolver-authority");
			const provider = "anthropic";
			const listed = "resolver-authority-listed";
			const bundled = "claude-opus-4-5";
			fx.authStorage.keys.setRuntime(provider, "resolver-authority-key");
			writeModelCache(
				provider,
				Date.now() - 2 * 24 * 60 * 60 * 1000,
				[testModel({ id: listed, provider, baseUrl: "https://api.anthropic.com", api: "anthropic-messages" })],
				true,
				"",
				fx.cacheDbPath,
			);
			const found = (registry: ModelRegistry) => [listed, bundled].map(id => registry.find(provider, id)?.id);
			// Control: the real plan reads the list at the vendor's own address, where an old list prunes nothing.
			const real = fx.make();
			const plan = real.rosterPlan(provider);
			expect(plan).toEqual([{ kind: "vendor", list: undefined }]);
			expect(found(real)).toEqual([listed, bundled]);
			fx.stubPlan(
				provider,
				plan.map(source => ({ ...source, kind: "endpoint" })),
			);
			expect(found(fx.make())).toEqual([listed, undefined]);
		}, 120_000);

		// The standard pass lets a fresh stored list spare an OAuth refresh only where the plan names the list: a list
		// named by the credential is known only to the pass that resolves the key. A stub that names anthropic's roster
		// by its credential makes the pass refresh the OAuth key; with the stub removed, the fresh list the real plan
		// names spares it. If this regresses, the pass takes the list's name from another test than the plan's.
		test("the standard pass refreshes an OAuth key unless the roster plan names a fresh stored list", async () => {
			const fx = await fixture("resolver-standard-key");
			const provider = "anthropic";
			await fx.authStorage.credentials.set(provider, {
				type: "oauth",
				access: "resolver-standard-access",
				refresh: "resolver-standard-refresh",
				expires: Date.now() - 60_000,
			});
			writeModelCache(
				provider,
				Date.now(),
				[
					testModel({
						id: "resolver-standard-listed",
						provider,
						baseUrl: "https://api.anthropic.com",
						api: "anthropic-messages",
					}),
				],
				true,
				"",
				fx.cacheDbPath,
			);
			const refreshes = async (registry: ModelRegistry) => {
				const resolve = spyOn(registry, "getApiKeyForProvider").mockResolvedValue(undefined);
				try {
					await registry.refreshDiscoverableProviders([provider], "online-if-uncached");
					return resolve.mock.calls.filter(([id]) => id === provider).length;
				} finally {
					resolve.mockRestore();
				}
			};
			// Control: the real plan names the vendor's list, which is fresh, so no OAuth refresh runs.
			const real = fx.make();
			expect(real.rosterPlan(provider).map(source => source.kind)).toEqual(["vendor"]);
			expect(await refreshes(real)).toBe(0);
			fx.stubPlan(provider, [{ kind: "credential", list: undefined }]);
			expect(await refreshes(fx.make())).toBe(1);
		}, 120_000);

		// The gateway pass leaves a pi-native gateway unasked where the plan puts an extension's fetcher first, which
		// replaces the gateway. A stub that puts a fetcher first makes the pass leave the gateway unasked; with the stub
		// removed the pass asks it. If this regresses, the pass takes the skip from another test than the plan's.
		test("the gateway pass asks a pi-native gateway unless the roster plan puts a fetcher first", async () => {
			const provider = "anthropic";
			const gateway = "https://resolver-gateway.example.invalid";
			const listed = "resolver-gateway-listed";
			let requests = 0;
			const fx = await fixture("resolver-gateway", async (input, init) => {
				if (!toRequest(input, init).url.startsWith(`${gateway}/v1/pi/models`)) {
					return new Response("", { status: 404 });
				}
				requests++;
				return Response.json({
					models: [
						toPiNativeModelSpec(testModel({ id: listed, provider, baseUrl: gateway, api: "anthropic-messages" })),
					],
				});
			});
			fs.writeFileSync(
				fx.modelsPath,
				JSON.stringify({
					providers: { [provider]: { baseUrl: gateway, apiKey: "resolver-gateway-key", transport: "pi-native" } },
				}),
			);
			// Control: the real plan reads the gateway, and the pass asks it.
			const real = fx.make();
			expect(real.rosterPlan(provider).map(source => source.kind)).toEqual(["gateway"]);
			await real.refreshProvider(provider, "online");
			expect({ requests, listed: real.find(provider, listed)?.id }).toEqual({ requests: 1, listed });
			fx.stubPlan(provider, [{ kind: "extension", list: "resolver-gateway-fetcher-list" }]);
			await fx.make().refreshProvider(provider, "online");
			expect(requests).toBe(1);
		}, 120_000);
	});

	describe("a keyless configured listing after a restart", () => {
		const envName = "LLAMA_CPP_BASE_URL";
		const saved = process.env[envName];
		afterEach(() => {
			if (saved === undefined) delete process.env[envName];
			else process.env[envName] = saved;
		});

		/**
		 * A keyless models-list entry's stored list answers for the address, API and literal headers that listed it: the
		 * list names what the adapter sends and writes into each row. An entry that moves to another of them offers none
		 * of the old list's rows after a restart, cold and after a failed refresh, and offers its own after its pass.
		 * The same entry, unchanged, reads its stored list with no request. If this regresses, a restart offers the rows
		 * the entry listed before it moved, with the old address or API, which the moved entry may not serve.
		 */
		const variants = {
			address: {
				first: { baseUrl: "https://keyless-one.example.invalid/v1" },
				second: { baseUrl: "https://keyless-two.example.invalid/v1" },
			},
			api: {
				first: { api: "openai-completions" },
				second: { api: "openai-responses" },
			},
			header: {
				first: { headers: { "x-tenant": "one" } },
				second: { headers: { "x-tenant": "two" } },
			},
		} as const;
		test.each([
			["another address", "address", "moved"],
			["the same address", "address", "unchanged"],
			["another API", "api", "moved"],
			["the same API", "api", "unchanged"],
			["another literal header", "header", "moved"],
			["the same literal header", "header", "unchanged"],
		] as const)(
			"a keyless entry reads only its own stored list: %s",
			async (_title, variant, step) => {
				const provider = "keyless-moved";
				const base = "https://keyless-one.example.invalid/v1";
				let failing = false;
				const asked: string[] = [];
				const fx = await fixture(`keyless-${variant}-${step}`, async (input, init) => {
					const request = toRequest(input, init);
					if (!request.url.endsWith("/models")) return new Response("", { status: 404 });
					asked.push(request.url);
					if (failing) return new Response("", { status: 503 });
					const origin = new URL(request.url).hostname.split(".")[0];
					const tenant = request.headers.get("x-tenant") ?? "none";
					return Response.json({ data: [{ id: `listed-${origin}-${tenant}` }], has_more: false });
				});
				const entry = (config: Record<string, unknown>) =>
					JSON.stringify({
						providers: {
							[provider]: {
								baseUrl: base,
								api: "openai-completions",
								auth: "none",
								discovery: { type: "openai-models-list" },
								...config,
							},
						},
					});
				const { first, second } = variants[variant];
				const firstId = variant === "header" ? "listed-keyless-one-one" : "listed-keyless-one-none";
				/**
				 * The rows of the first entry's list: its id, and for the API variant the old API as well (the same address
				 * lists the same id under either API, so a row rebuilt under the new API is not the old list's).
				 */
				const firstRows = (registry: ModelRegistry) =>
					registry
						.getAll()
						.filter(
							model =>
								model.provider === provider &&
								model.id === firstId &&
								(variant !== "api" || model.api === "openai-completions"),
						)
						.map(model => ({ baseUrl: model.baseUrl, api: model.api }));
				fs.writeFileSync(fx.modelsPath, entry(first));
				const listing = fx.make();
				await listing.refreshDiscoverableProviders([provider], "online");
				const landed = firstRows(listing);
				expect(landed.map(row => row.api)).toEqual(["openai-completions"]);
				asked.length = 0;
				if (step === "unchanged") {
					// Control: the same entry reads its stored list with no request.
					expect({ rows: firstRows(fx.make()), asked }).toEqual({ rows: landed, asked: [] });
					return;
				}
				fs.writeFileSync(fx.modelsPath, entry(second));
				const restarted = fx.make();
				const cold = firstRows(restarted);
				failing = true;
				await restarted.refreshDiscoverableProviders([provider], "online");
				const afterFailure = firstRows(restarted);
				failing = false;
				await restarted.refreshDiscoverableProviders([provider], "online");
				const secondIds = restarted
					.getAll()
					.filter(model => model.provider === provider)
					.map(model => model.id);
				expect({ cold, afterFailure }).toEqual({ cold: [], afterFailure: [] });
				expect(secondIds).toEqual([
					variant === "address"
						? "listed-keyless-two-none"
						: variant === "header"
							? "listed-keyless-one-two"
							: "listed-keyless-one-none",
				]);
				if (variant === "api") expect(restarted.find(provider, firstId)?.api).toBe("openai-responses");
			},
			120_000,
		);

		// The implicit llama.cpp entry lists from its primary address and then, while `LLAMA_CPP_BASE_URL` is unset, from
		// the second default address; each row keeps the address that answered. Pinning the same primary by the
		// environment leaves no fallback, so the list the fallback answered is no answer of this entry: a restart offers
		// none of it, cold and after a failed refresh. Unpinned, a restart reads it with no request (control). If this
		// regresses, the pinned entry offers models at an address it never asks.
		test.each([
			["the primary pinned", "pinned"],
			["the same addresses", "unchanged"],
		] as const)(
			"an implicit llama.cpp list from its fallback address is not the pinned primary's: %s",
			async (_title, step) => {
				const provider = "llama.cpp";
				const listed = "llama-fallback-listed";
				const asked: string[] = [];
				delete process.env[envName];
				const fx = await fixture(`llama-fallback-${step}`, async (input, init) => {
					const url = toRequest(input, init).url;
					if (!url.endsWith("/models")) return new Response("", { status: 404 });
					asked.push(url);
					if (!url.startsWith("http://127.0.0.1:9931/")) return new Response("", { status: 503 });
					return Response.json({ data: [{ id: listed }] });
				});
				const rows = (registry: ModelRegistry) =>
					registry
						.getAll()
						.filter(model => model.provider === provider && model.id === listed)
						.map(model => model.baseUrl);
				const listing = fx.make();
				await listing.refreshDiscoverableProviders([provider], "online");
				expect(rows(listing)).toEqual(["http://127.0.0.1:9931/v1"]);
				asked.length = 0;
				if (step === "unchanged") {
					expect({ rows: rows(fx.make()), asked }).toEqual({ rows: ["http://127.0.0.1:9931/v1"], asked: [] });
					return;
				}
				process.env[envName] = "http://127.0.0.1:8080";
				const restarted = fx.make();
				const cold = rows(restarted);
				await restarted.refreshDiscoverableProviders([provider], "online");
				expect({
					cold,
					afterFailure: rows(restarted),
					fallbackAsked: asked.some(url => url.includes(":9931/")),
				}).toEqual({ cold: [], afterFailure: [], fallbackAsked: false });
			},
			120_000,
		);

		// An OpenRouter-backed entry lists OpenRouter's public roster, which names no address of the entry, and writes
		// the entry's own serving address (OpenRouter's when the entry names none) into every row. An entry moved to
		// another serving address offers no row that serves at the old one after a restart, cold and after a failed
		// refresh; unchanged, it reads its rows with no request (control). A named address is written over each stored
		// row on read already; an entry that drops its address has no such rewrite. If this regresses, a restart sends
		// requests to the address the entry left.
		test.each([
			["another serving address", "moved"],
			["OpenRouter's own serving address", "default"],
			["the same serving address", "unchanged"],
		] as const)(
			"an OpenRouter-backed keyless entry serves only at its own address after a restart: %s",
			async (_title, step) => {
				const provider = "keyless-relay";
				const first = "https://relay-one.example.invalid/api/v1";
				const second = "https://relay-two.example.invalid/api/v1";
				const listed = "acme/relay-listed";
				let failing = false;
				let requests = 0;
				const fx = await fixture(`keyless-relay-${step}`, async (input, init) => {
					const url = toRequest(input, init).url;
					if (!url.startsWith("https://openrouter.ai/api/v1/models")) return new Response("", { status: 404 });
					requests++;
					if (failing) return new Response("", { status: 503 });
					return Response.json({
						data: [
							{
								id: listed,
								name: "Relay Listed",
								context_length: 8192,
								supported_parameters: ["tools", "tool_choice"],
								pricing: { prompt: "0", completion: "0" },
								architecture: { modality: "text->text", input_modalities: ["text"] },
							},
						],
					});
				});
				const entry = (baseUrl: string | undefined) =>
					JSON.stringify({
						providers: {
							[provider]: {
								...(baseUrl ? { baseUrl } : {}),
								api: "openai-completions",
								auth: "none",
								discovery: { type: "openrouter" },
							},
						},
					});
				const served = (registry: ModelRegistry) => registry.find(provider, listed)?.baseUrl;
				fs.writeFileSync(fx.modelsPath, entry(first));
				const listing = fx.make();
				await listing.refreshDiscoverableProviders([provider], "online");
				expect(served(listing)).toBe(first);
				requests = 0;
				if (step === "unchanged") {
					expect({ served: served(fx.make()), requests }).toEqual({ served: first, requests: 0 });
					return;
				}
				const target = step === "default" ? "https://openrouter.ai/api/v1" : second;
				fs.writeFileSync(fx.modelsPath, entry(step === "default" ? undefined : second));
				const restarted = fx.make();
				const cold = served(restarted);
				failing = true;
				await restarted.refreshDiscoverableProviders([provider], "online");
				const afterFailure = served(restarted);
				failing = false;
				await restarted.refreshDiscoverableProviders([provider], "online");
				// A row at the new address (the route rebuilt on read) is this entry's; one at the old address is not.
				expect({ cold: cold === first, afterFailure: afterFailure === first, landed: served(restarted) }).toEqual({
					cold: false,
					afterFailure: false,
					landed: target,
				});
			},
			120_000,
		);
	});
});
