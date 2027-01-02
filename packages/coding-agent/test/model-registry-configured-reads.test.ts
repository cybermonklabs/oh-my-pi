import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import * as oauth from "@oh-my-pi/pi-ai/oauth";
import * as modelCache from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { invalidateCommandConfig } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { testModel } from "./helpers/t-model-3";

/** The address a fake `fetch` was asked for. */
const urlOf = (input: unknown) => (input instanceof Request ? input.url : String(input));

/** Lets `count` turns of the event loop run. */
async function turns(count: number): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Lets turns run until `check` holds, for at most ten seconds of the real clock. Returns whether it held. */
async function until(check: () => boolean): Promise<boolean> {
	const deadline = Date.now() + 10_000;
	while (!check()) {
		if (Date.now() > deadline) return false;
		await turns(1);
	}
	return true;
}

/** The name of the stored list that holds a row `id`, whatever name it has; undefined when none does. */
function storedLocator(cacheDbPath: string, id: string): string | undefined {
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const rows = db
			.query<{ provider_id: string; models: string }, []>("SELECT provider_id, models FROM model_cache")
			.all();
		return rows.find(row => row.models.includes(JSON.stringify(id)))?.provider_id;
	} finally {
		db.close();
	}
}

describe("ModelRegistry configured and startup reads", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** One auth store, models file and model cache, and the registries a row builds on them. */
	async function fixture(name: string, fetch: FetchImpl) {
		const tempDir = TempDir.createSync(`@model-registry-configured-reads-${name}-`);
		cleanup.push(() => tempDir.remove().catch(() => {}));
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		cleanup.push(() => authStorage.close());
		const modelsPath = path.join(tempDir.path(), "models.json");
		const cacheDbPath = path.join(tempDir.path(), "models.db");
		const registries: ModelRegistry[] = [];
		cleanup.push(() => {
			for (const registry of registries) registry.dispose();
		});
		const make = () => {
			const registry = new ModelRegistry(authStorage, modelsPath, {
				settings: Settings.isolated(),
				cacheDbPath,
				fetch,
			});
			registries.push(registry);
			return registry;
		};
		/** Counts env keys as absent, so only the keys a row sets make a provider available. */
		const maskEnvKeys = () => {
			const source = authStorage.keys.source.bind(authStorage.keys);
			const spy = spyOn(authStorage.keys, "source").mockImplementation((provider, options) => {
				const auth = source(provider, options);
				return auth?.kind === "env" ? undefined : auth;
			});
			cleanup.push(() => spy.mockRestore());
		};
		return { authStorage, modelsPath, cacheDbPath, dir: tempDir.path(), make, maskEnvKeys };
	}

	/**
	 * A `!command` key that reads a new FIFO, so each run waits until `release` writes the key it prints. At cleanup
	 * a writer no run took is stopped, and a run still waiting reads end of file.
	 */
	function heldKey(dir: string, name: string) {
		const fifo = path.join(dir, `${name}.fifo`);
		if (Bun.spawnSync(["mkfifo", fifo]).exitCode !== 0) throw new Error("mkfifo failed");
		const writers: Bun.Subprocess[] = [];
		cleanup.push(async () => {
			for (const writer of writers) writer.kill();
			await Promise.all(writers.map(writer => writer.exited));
			fs.closeSync(fs.openSync(fifo, "r+"));
		});
		const script = [
			`const fs = require("node:fs");`,
			`process.stdout.write(fs.readFileSync(${JSON.stringify(fifo)}, "utf8"));`,
		].join(" ");
		return {
			command: `!"${process.execPath}" -e '${script}'`,
			/** Writes `key` for the next run; the writer waits for a run to open the FIFO. */
			release(key: string) {
				writers.push(Bun.spawn(["sh", "-c", 'printf "%s" "$0" > "$1"', key, fifo], { stdout: "ignore" }));
			},
		};
	}

	const anthropic = "anthropic";
	const inception = "inception";

	/** Keeps Inception paused (its auth rules turn it off), or turns it back on, until the row ends. */
	function pauseInception(paused: boolean) {
		cleanup.push(() => oauth.setUnpausedProviders([]));
		oauth.setUnpausedProviders(paused ? [] : [inception]);
		expect(oauth.providerPauseReason(inception) !== undefined).toBe(paused);
	}

	// A paused provider has no usable auth: its binding is `absent` and nothing is read for it. The configured
	// startup read must take the binding the registry installs, so a paused entry reads no stored list. Input: an
	// earlier session, with Inception turned on, lists a configured keyless Inception entry, which stores its list;
	// Inception is paused again and the entry now needs a key, with none set. Expected: a new registry offers none
	// of the stored list, with no request. Control: the same entry left keyless (`auth: none`, never paused) reads
	// the stored list at once. If this regresses, the startup read names the list itself, before and apart from the
	// binding, and a paused provider offers models that fail at request time.
	test.each([
		["the entry needs a key, none is set", "required"],
		["the entry stays keyless", "keyless"],
	] as const)(
		"a configured startup read takes no stored list while its provider's auth is paused: %s",
		async (_title, auth) => {
			const address = `https://paused-configured-${auth}.example.invalid/v1`;
			const listed = `paused-configured-${auth}-listed`;
			let requests = 0;
			const fx = await fixture(`paused-${auth}`, async input => {
				if (!urlOf(input).startsWith(`${address}/models`)) return new Response("", { status: 404 });
				requests++;
				return Response.json({ data: [{ id: listed }], has_more: false });
			});
			fx.maskEnvKeys();
			const entry = (keyless: boolean) =>
				JSON.stringify({
					providers: {
						[inception]: {
							baseUrl: address,
							api: "openai-completions",
							...(keyless && { auth: "none" }),
							discovery: { type: "openai-models-list" },
						},
					},
				});
			pauseInception(false);
			fs.writeFileSync(fx.modelsPath, entry(true));
			const earlier = fx.make();
			await earlier.refreshDiscoverableProviders([inception], "online");
			expect({ requests, found: earlier.find(inception, listed)?.id }).toEqual({ requests: 1, found: listed });
			pauseInception(true);
			fs.writeFileSync(fx.modelsPath, entry(auth === "keyless"));
			const owner = fx.make();
			expect({ found: owner.find(inception, listed)?.id, requests }).toEqual({
				found: auth === "keyless" ? listed : undefined,
				requests: 1,
			});
		},
		120_000,
	);

	// The same rule where the key is set and names the list (Bifrost has a full-key helper, decision D1(a)), so only
	// the binding can stop the read: a paused provider binds every source `absent`, whatever key is set. The startup
	// read must take the binding the registry installs before it reads. Input: an earlier session lists a configured
	// Bifrost entry with a literal key and stores its list; then the auth rules pause Bifrost (the row supplies the
	// pause reason a `disabled` rule gives). Expected: a new registry opens no list of the entry and offers none of
	// its rows, with no request. Control: not paused, the new registry reads the list at once. If this regresses,
	// the configured startup read names its list apart from the binding (before it is seeded), and a paused
	// provider offers models that fail at request time.
	test.each([
		["paused", true],
		["not paused", false],
	] as const)(
		"a configured startup read of a keyed list takes the installed binding, which a pause makes absent: %s",
		async (_title, paused) => {
			const provider = "bifrost";
			const address = `https://paused-keyed-${paused}.example.invalid/v1`;
			const listed = `paused-keyed-${paused}-listed`;
			let requests = 0;
			const fx = await fixture(`paused-keyed-${paused}`, async input => {
				if (!urlOf(input).startsWith(`${address}/models`)) return new Response("", { status: 404 });
				requests++;
				return Response.json({ data: [{ id: listed }], has_more: false });
			});
			fx.maskEnvKeys();
			fs.writeFileSync(
				fx.modelsPath,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: address,
							api: "openai-completions",
							apiKey: `paused-keyed-${paused}-key`,
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			const earlier = fx.make();
			await earlier.refreshDiscoverableProviders([provider], "online");
			expect({ requests, found: earlier.find(provider, listed)?.id }).toEqual({ requests: 1, found: listed });
			const locator = storedLocator(fx.cacheDbPath, listed);
			expect(locator).toBeDefined();
			const reason = oauth.providerPauseReason;
			const pause = spyOn(oauth, "providerPauseReason").mockImplementation(id =>
				paused && id === provider ? "paused for this row" : reason(id),
			);
			cleanup.push(() => pause.mockRestore());
			const single = spyOn(modelCache, "readModelCache");
			const batch = spyOn(modelCache, "readModelCaches");
			cleanup.push(() => {
				single.mockRestore();
				batch.mockRestore();
			});
			const owner = fx.make();
			const lists = [
				...single.mock.calls.map(call => String(call[0])),
				...batch.mock.calls.flatMap(call => [...call[0]].map(String)),
			];
			const found = owner.find(provider, listed)?.id;
			// The stand-in pause reaches the registry: the binding it publishes for the entry is `absent` exactly when
			// paused. A build that publishes no binding state for a mirror skips this check.
			const mirror = owner.subscribeMirror(() => {});
			const published = mirror.snapshot.discovery?.rosters?.find(([id]) => id === provider)?.[1];
			mirror.unsubscribe();
			if (Array.isArray(published) && published.every(source => typeof source === "object" && "id" in source)) {
				expect(published.some(source => source.id === "absent")).toBe(paused);
			}
			expect({ opened: lists.includes(locator ?? ""), found, requests }).toEqual({
				opened: !paused,
				found: paused ? undefined : listed,
				requests: 1,
			});
		},
		120_000,
	);

	// The catalog prewarm reads each armed stored list ahead of the model picker. It must read only a list the
	// registry may read: a paused provider's binding is `absent`, so its list is not read until it is resumed.
	// Input: Inception with a runtime key and a stored list, paused by its auth rules; a new registry prewarms its
	// catalog. Expected: the prewarm opens no Inception list, and no Inception row is offered. Control: with
	// Inception turned back on, the prewarm reads the list and the row is offered. If this regresses, the prewarm
	// opens the stored list of a provider whose auth gives no access.
	test.each([
		["paused", true],
		["turned back on", false],
	] as const)(
		"the catalog prewarm opens no stored list of a paused provider: %s",
		async (_title, paused) => {
			const listed = `prewarm-paused-${paused}-listed`;
			let requests = 0;
			const fx = await fixture(`prewarm-${paused}`, async () => {
				requests++;
				return new Response("", { status: 404 });
			});
			fx.maskEnvKeys();
			pauseInception(paused);
			fx.authStorage.keys.setRuntime(inception, `prewarm-paused-${paused}-key`);
			const list = resolveModelCacheProviderId(inception);
			modelCache.writeModelCache(
				list,
				Date.now(),
				[testModel({ id: listed, provider: inception, baseUrl: "https://api.inceptionlabs.ai/v1" })],
				true,
				"",
				fx.cacheDbPath,
			);
			const owner = fx.make();
			const reads = spyOn(modelCache, "readModelCache");
			cleanup.push(() => reads.mockRestore());
			await owner.prewarmCatalog();
			expect({
				read: reads.mock.calls.some(call => call[0] === list),
				offered: owner.find(inception, listed)?.id,
				requests,
			}).toEqual({ read: !paused, offered: paused ? undefined : listed, requests: 0 });
		},
		120_000,
	);

	// The startup role check may say "no collision" only from lists it has read. A configured Bifrost entry (a
	// provider with a full-key helper, so its list is named by its key) has a `!command` key that has not printed
	// yet: its list is unknown, and the check must not prove absence from it. Input: an earlier session stored the
	// entry's list under the printed key; that stored list also holds a model with the role's id; the role names
	// anthropic, which has a key. Expected: while the key is held the check answers something other than "none";
	// once the key prints and the registry reads the list, it names the collision; an id no list holds gets "none".
	// Control: a literal key names the collision at once. If this regresses, a startup role resolves to anthropic
	// while the configured entry's model with the same id would have shadowed it.
	test.each([
		["a literal key", "literal"],
		["a held command key", "command"],
	] as const)(
		"the startup role check proves no collision from a configured entry only from its read list: %s",
		async (_title, keyKind) => {
			const provider = "bifrost";
			const address = `https://role-configured-${keyKind}.example.invalid/v1`;
			const value = `role-configured-${keyKind}-key`;
			const listed = `role-configured-${keyKind}-listed`;
			const shared = `role-configured-${keyKind}-shared`;
			let requests = 0;
			const fx = await fixture(`role-${keyKind}`, async input => {
				if (!urlOf(input).startsWith(`${address}/models`)) return new Response("", { status: 404 });
				requests++;
				return Response.json({ data: [{ id: listed }], has_more: false });
			});
			fx.maskEnvKeys();
			fx.authStorage.keys.setRuntime(anthropic, `role-configured-${keyKind}-anthropic-key`);
			const held = heldKey(fx.dir, "role");
			fs.writeFileSync(
				fx.modelsPath,
				JSON.stringify({
					providers: {
						[provider]: {
							baseUrl: address,
							api: "openai-completions",
							apiKey: keyKind === "command" ? held.command : value,
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
			// An earlier session lists the entry once and stores its list; the stored list then also holds the role's id.
			const earlier = fx.make();
			const pass = earlier.refreshDiscoverableProviders([provider], "online");
			if (keyKind === "command") held.release(value);
			await pass;
			expect({ requests, found: earlier.find(provider, listed)?.id }).toEqual({ requests: 1, found: listed });
			const locator = storedLocator(fx.cacheDbPath, listed);
			expect(locator).toBeDefined();
			const row = (id: string) => testModel({ id, provider, baseUrl: address });
			modelCache.writeModelCache(locator ?? "", Date.now(), [row(listed), row(shared)], true, "", fx.cacheDbPath);
			invalidateCommandConfig(held.command);
			const registry = fx.make();
			const blocker = (id: string) => registry.hydratedStartupRoleBlocker(anthropic, new Set([id]));
			const during = blocker(shared);
			if (keyKind === "command") held.release(value);
			await until(() => registry.find(provider, shared) !== undefined);
			expect({
				during,
				shared: blocker(shared),
				none: blocker(`role-configured-${keyKind}-none`),
				requests,
			}).toEqual({
				during: expect.anything(),
				shared: `collision:literal-id:${provider}`,
				none: undefined,
				requests: 1,
			});
		},
		120_000,
	);

	// The same check for a built-in provider whose list its key names (OpenCode Go). A key the registry knows only by
	// resolving it (a stored key) leaves that list unknown until a hydration reads it, so the check must not prove
	// absence from the provider's keyless list name, which no key names. Input: a stored OpenCode Go key whose list
	// holds a model with the role's id; the role names anthropic, which has a key. Expected: before the hydration
	// the check answers something other than "none"; after it, the collision; an id no list holds gets "none".
	// Control: the same key configured as a literal, which a read names at once. If this regresses, a startup role
	// resolves to anthropic while the stored key's model with the same id would have shadowed it.
	test.each([
		["a configured literal key", "configured"],
		["a stored key", "stored"],
	] as const)(
		"the startup role check proves no collision from a key-named list only from its read list: %s",
		async (_title, keyKind) => {
			const provider = "opencode-go";
			const value = `role-stored-${keyKind}-key`;
			const shared = `role-stored-${keyKind}-shared`;
			let requests = 0;
			const fx = await fixture(`role-stored-${keyKind}`, async () => {
				requests++;
				return new Response("", { status: 404 });
			});
			fx.maskEnvKeys();
			fx.authStorage.keys.setRuntime(anthropic, `role-stored-${keyKind}-anthropic-key`);
			if (keyKind === "configured") {
				fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [provider]: { apiKey: value } } }));
			} else {
				await fx.authStorage.credentials.set(provider, { type: "api_key", key: value });
			}
			modelCache.writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey: value }),
				Date.now(),
				[testModel({ id: shared, provider, baseUrl: "https://opencode.ai/zen/go/v1", api: "openai-responses" })],
				true,
				"",
				fx.cacheDbPath,
			);
			const registry = fx.make();
			const blocker = (id: string) => registry.hydratedStartupRoleBlocker(anthropic, new Set([id]));
			const during = blocker(shared);
			await registry.hydrateCredentialScopedModelCaches(new Set([provider]));
			expect({
				during: keyKind === "configured" ? "not checked" : during,
				shared: blocker(shared),
				none: blocker(`role-stored-${keyKind}-none`),
				requests,
			}).toEqual({
				during: expect.anything(),
				shared: `collision:literal-id:${provider}`,
				none: undefined,
				requests: 0,
			});
		},
		120_000,
	);
});
