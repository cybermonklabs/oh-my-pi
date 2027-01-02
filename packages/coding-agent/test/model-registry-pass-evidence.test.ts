import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { isJudgmentApi } from "@oh-my-pi/pi-ai/judgment";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { encodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { testModel } from "./helpers/t-model-3";

/** The request a fake fetch receives, from either argument form. */
function toRequest(input: Parameters<FetchImpl>[0], init: Parameters<FetchImpl>[1]): Request {
	return input instanceof Request ? new Request(input, init) : new Request(String(input), init);
}

const notFound: FetchImpl = async () => new Response("", { status: 404 });

const definition = {
	name: "Fixture",
	reasoning: false,
	input: ["text"] as ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

/** The environment variable a redirected endpoint's tenant header names. */
const TENANT_ENV = "OMP_PASS_EVIDENCE_TENANT";

/** The environment values these rows read; each row starts with none of them set. */
const ROW_ENV = ["ANTHROPIC_API_KEY", "OPENCODE_API_KEY", "OPENAI_API_KEY", TENANT_ENV];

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

/** Waits for the registry's auth re-resolution; a registry without that barrier gets event-loop turns instead. */
async function settled(registry: ModelRegistry): Promise<void> {
	if ("authSettled" in registry && typeof registry.authSettled === "function") await registry.authSettled();
	else await turns(20);
}

/** A `!command` key that runs `script` with this process's runtime and prints what the script writes. */
const scriptKey = (script: string) => `!"${process.execPath}" -e '${script}'`;

/** Stores `id` as the only row of the list `locator` names. */
function storeList(cacheDbPath: string, locator: string, provider: string, id: string) {
	writeModelCache(
		locator,
		Date.now(),
		[testModel({ id, provider, baseUrl: "https://opencode.ai/zen/go/v1", api: "openai-responses" })],
		true,
		"",
		cacheDbPath,
	);
}

/** Whether any list stored in `cacheDbPath`, whatever name it has, holds a row `id`. */
function storesModel(cacheDbPath: string, id: string): boolean {
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const rows = db.query<{ models: string }, []>("SELECT models FROM model_cache").all();
		return rows.some(row => row.models.includes(JSON.stringify(id)));
	} finally {
		db.close();
	}
}

/** A configured entry that lists `address`'s `/models` with `apiKey`; `newer` dates the file after its last write. */
function configuredEntry(modelsPath: string, provider: string, address: string, apiKey: string, newer = false) {
	const previous = newer ? fs.statSync(modelsPath).mtimeMs : 0;
	fs.writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				[provider]: {
					baseUrl: address,
					api: "openai-completions",
					apiKey,
					discovery: { type: "openai-models-list" },
				},
			},
		}),
	);
	if (newer) {
		const changed = new Date(previous + 2_000);
		fs.utimesSync(modelsPath, changed, changed);
	}
}

describe("ModelRegistry pass evidence", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** One auth store, models file and model cache, and the registries a row builds on them. */
	async function fixture(name: string, fetch: FetchImpl = notFound) {
		for (const variable of ROW_ENV) {
			const saved = process.env[variable];
			delete process.env[variable];
			cleanup.push(() => {
				if (saved === undefined) delete process.env[variable];
				else process.env[variable] = saved;
			});
		}
		const tempDir = TempDir.createSync(`@model-registry-pass-evidence-${name}-`);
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
		/** A mirror of `owner` that applies every batch the owner sends. */
		const mirrorOf = (owner: ModelRegistry) => {
			const mirror = make(owner);
			const subscription = owner.subscribeMirror(batch => mirror.applyMirrorBatch(batch));
			cleanup.push(subscription.unsubscribe);
			mirror.applyMirrorBatch(subscription.snapshot);
			return mirror;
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
		return { authStorage, modelsPath, cacheDbPath, dir: tempDir.path(), make, mirrorOf, maskEnvKeys };
	}

	/**
	 * A `!command` key that reads a new FIFO, so each run waits until `release` writes the key it prints. Each run
	 * notes in a log when it starts to wait and when it has read. At cleanup a writer no run took is stopped, and a run
	 * still waiting reads end of file.
	 */
	function heldKey(dir: string, name: string) {
		const fifo = path.join(dir, `${name}.fifo`);
		const log = path.join(dir, `${name}.log`);
		if (Bun.spawnSync(["mkfifo", fifo]).exitCode !== 0) throw new Error("mkfifo failed");
		fs.writeFileSync(log, "");
		const writers: Bun.Subprocess[] = [];
		cleanup.push(async () => {
			for (const writer of writers) writer.kill();
			await Promise.all(writers.map(writer => writer.exited));
			fs.closeSync(fs.openSync(fifo, "r+"));
		});
		const script = [
			`const fs = require("node:fs");`,
			`fs.appendFileSync(${JSON.stringify(log)}, "waits\\n");`,
			`const key = fs.readFileSync(${JSON.stringify(fifo)}, "utf8");`,
			`fs.appendFileSync(${JSON.stringify(log)}, "read\\n");`,
			`process.stdout.write(key);`,
		].join(" ");
		const noted = (step: string) => fs.readFileSync(log, "utf8").split("\n").includes(step);
		return {
			command: scriptKey(script),
			/** Writes `key` for the next run; the writer waits for a run to open the FIFO. */
			release(key: string) {
				writers.push(Bun.spawn(["sh", "-c", 'printf "%s" "$0" > "$1"', key, fifo], { stdout: "ignore" }));
			},
			waits: () => noted("waits"),
		};
	}

	/**
	 * Holds `provider`'s key resolutions (`keys.peek`) on gates the row releases, while `hold` is in force. Every
	 * resolution for the provider is counted, held or not.
	 */
	function peekGates(authStorage: AuthStorage, provider: string) {
		const peek = authStorage.keys.peek.bind(authStorage.keys);
		const gates: PromiseWithResolvers<void>[] = [];
		const released = new Set<number>();
		let holding = false;
		let asked = 0;
		const spy = spyOn(authStorage.keys, "peek").mockImplementation((id, options) => {
			const resolved = peek(id, options);
			if (id !== provider) return resolved;
			asked++;
			if (!holding) return resolved;
			const gate = Promise.withResolvers<void>();
			gates.push(gate);
			return gate.promise.then(() => resolved);
		});
		const release = (index: number) => {
			released.add(index);
			gates[index]?.resolve();
		};
		const releaseAll = () => {
			for (const index of gates.keys()) release(index);
		};
		cleanup.push(() => {
			releaseAll();
			spy.mockRestore();
		});
		return {
			/** Holds each later resolution for the provider. */
			hold: () => {
				holding = true;
			},
			/** Holds no later resolution; the held ones stay held. */
			stop: () => {
				holding = false;
			},
			/** How many resolutions for the provider were asked. */
			asked: () => asked,
			/** How many resolutions were held. */
			count: () => gates.length,
			/** How many held resolutions wait for their release. */
			pending: () => gates.length - released.size,
			release,
			releaseAll,
		};
	}

	describe("header evidence belongs to the pass that used it", () => {
		const anthropic = "anthropic";
		const GATEWAY = "https://pass-evidence-gateway.example.invalid/v1";
		const tenantModel = (tenant: string | null, page: string) => `claude-${tenant}-${page}-4172`;

		/** Anthropic at the gateway with `headers`; the key is built from parts so the secret scan does not read it. */
		function configureGateway(modelsPath: string, headers: Record<string, string>) {
			const entry = { baseUrl: GATEWAY, ["api" + "Key"]: "pass-evidence-gateway-key", headers };
			fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [anthropic]: entry } }));
		}

		/** The gateway's model list: each page names the tenant of the request's `x-tenant` header. */
		function gateway(
			sent: (string | null)[],
			answer: (request: Request, first: boolean) => Response | Promise<Response> | undefined,
		): FetchImpl {
			return async (input, init) => {
				const request = toRequest(input, init);
				if (request.url.startsWith("https://catalog.stencil.so/")) return Response.json({});
				const url = new URL(request.url);
				if (!request.url.startsWith(GATEWAY) || !url.pathname.endsWith("/models")) {
					return new Response("", { status: 404 });
				}
				sent.push(request.headers.get("x-tenant"));
				const first = url.searchParams.get("after_id") === null;
				return (await answer(request, first)) ?? new Response("", { status: 404 });
			};
		}

		/** One page of an Anthropic model list that holds `id` and says whether more follow. */
		const page = (id: string, more: boolean) =>
			Response.json({ data: [{ id, type: "model", display_name: id }], has_more: more, first_id: id, last_id: id });

		/** The tenant-named rows `registry` offers for Anthropic. */
		const tenantRows = (registry: ModelRegistry) =>
			registry
				.getAll()
				.filter(model => model.provider === anthropic && model.id.endsWith("-4172"))
				.map(model => model.id)
				.sort();

		// A redirected Anthropic list reads several pages, and each page of one pass carries the tenant header value the
		// pass used first, here an environment reference. The value changes after the first page: the pass may send the
		// first value again or stop, but it never sends the second value, and never lands the second value's rows
		// beside the first value's. With the same value the pass reads both pages (control). If this regresses, one
		// pass lands a roster that mixes the models of two tenants.
		test.each([
			["the env value changes after the first page", "moved"],
			["the same value", "unchanged"],
		] as const)(
			"a paged redirected Anthropic list sends one tenant value on every page: %s",
			async (_title, step) => {
				const tenants = ["tenant-a", "tenant-b"];
				const sent: (string | null)[] = [];
				const fx = await fixture(
					`paged-tenant-${step}`,
					gateway(sent, (request, first) => {
						if (first && step === "moved") process.env[TENANT_ENV] = tenants[1];
						const tenant = request.headers.get("x-tenant");
						return page(tenantModel(tenant, first ? "page-one" : "page-two"), first);
					}),
				);
				process.env[TENANT_ENV] = tenants[0];
				configureGateway(fx.modelsPath, { "x-tenant": TENANT_ENV });
				const owner = fx.make();
				await owner.refreshProvider(anthropic, "online");
				const rows = tenantRows(owner);
				if (step === "unchanged") {
					expect({ sent, rows }).toEqual({
						sent: [tenants[0], tenants[0]],
						rows: [tenantModel(tenants[0], "page-one"), tenantModel(tenants[0], "page-two")],
					});
					return;
				}
				expect({
					first: sent[0],
					otherSent: sent.filter(tenant => tenant !== tenants[0]),
					otherRows: rows.filter(id => !id.includes(tenants[0])),
				}).toEqual({ first: tenants[0], otherSent: [], otherRows: [] });
			},
			120_000,
		);

		// A redirected Anthropic slice answers for the header values its own pass sent: an environment tenant value and
		// a relay token a command prints. An older pass sends tenant value one and its answer is held; a newer pass then
		// reads the tenant value again and fails; the older answer then lands. When the relay command is invalidated,
		// the owner checks the slice against the values the older pass sent: a newer value drops the slice, and the same
		// value keeps it (control). If this regresses, a newer pass that failed makes the older tenant's models look
		// current, and a session keeps offering them after the tenant changed.
		test.each([
			["a newer pass that failed read another tenant value", "moved"],
			["a newer pass that failed read the same tenant value", "unchanged"],
		] as const)(
			"a redirected Anthropic slice is checked against the header values its own pass sent: %s",
			async (_title, step) => {
				const tenants = ["tenant-a", "tenant-b"];
				const sent: (string | null)[] = [];
				const entered = Promise.withResolvers<void>();
				const answered = Promise.withResolvers<void>();
				let requests = 0;
				const fx = await fixture(
					`slice-evidence-${step}`,
					gateway(sent, async request => {
						requests++;
						if (requests > 1) return new Response("unavailable", { status: 503 });
						entered.resolve();
						await answered.promise;
						return page(tenantModel(request.headers.get("x-tenant"), "listed"), false);
					}),
				);
				process.env[TENANT_ENV] = tenants[0];
				configureGateway(fx.modelsPath, {
					"x-tenant": TENANT_ENV,
					"x-relay": scriptKey(`process.stdout.write("pass-evidence-relay")`),
				});
				const listed = tenantModel(tenants[0], "listed");
				const owner = fx.make();
				const older = owner.refreshProvider(anthropic, "online");
				try {
					await Promise.race([entered.promise, older]);
					process.env[TENANT_ENV] = step === "moved" ? tenants[1] : tenants[0];
					await owner.refreshProvider(anthropic, "online");
				} finally {
					answered.resolve();
				}
				await older;
				const landed = owner.find(anthropic, listed)?.id;
				owner.invalidateCommandConfigs();
				await settled(owner);
				await turns(5);
				expect({
					first: sent[0],
					later: [...new Set(sent.slice(1))],
					landed,
					after: owner.find(anthropic, listed)?.id,
				}).toEqual({
					first: tenants[0],
					later: [step === "moved" ? tenants[1] : tenants[0]],
					landed: listed,
					after: step === "moved" ? undefined : listed,
				});
			},
			120_000,
		);
	});

	describe("an offline pass beside a composite roster", () => {
		// Codex's special manager and an extension's fetcher land one composite. The fetcher's key is a literal its
		// registration pins, so its list is stored; Codex's accounts keep no stored list. An online pass lands both
		// slots. An offline pass of the same owner, or a registry built later, before its own online pass, has no Codex
		// list to read: the owner keeps the composite it has, and the later registry, read cold, after its startup
		// hydration or after an offline refresh, offers what a registry with no stored fetcher list offers, never the
		// fetcher's rows alone. The later registry's own online pass lands both (control). If this regresses, an
		// offline refresh drops the signed-in account's Codex models and keeps only the extension's, and a new session
		// starts with the extension's half of a roster.
		test.each([
			["an offline refresh of the same owner", "offline"],
			["a registry built later, read cold", "cold"],
			["a registry built later, after its startup hydration", "hydrated"],
			["a registry built later, after an offline refresh", "fresh-offline"],
		] as const)(
			"a Codex composite offers its native and fetcher slots together or neither: %s",
			async (_title, arm) => {
				const provider = "openai-codex";
				const source = "ext://model-registry-pass-evidence-codex";
				const special = "codex-partial-special";
				const fetched = "codex-partial-fetched";
				const fx = await fixture(`codex-partial-${arm}`, async (input, init) => {
					const request = toRequest(input, init);
					if (!request.url.startsWith("https://chatgpt.com/backend-api/codex/models")) {
						return new Response("", { status: 404 });
					}
					return Response.json({
						models: [
							{
								slug: special,
								display_name: special,
								context_window: 272_000,
								supported_in_api: true,
								input_modalities: ["text"],
							},
						],
					});
				});
				const register = (registry: ModelRegistry, from = source) =>
					registry.registerProvider(
						provider,
						{
							api: "openai-codex-responses",
							apiKey: "codex-partial-extension-key",
							fetchDynamicModels: async () => [{ ...definition, id: fetched }],
						},
						from,
					);
				const found = (registry: ModelRegistry) => [special, fetched].map(id => registry.find(provider, id)?.id);
				await fx.authStorage.credentials.set(provider, {
					type: "oauth",
					access: "codex-partial-access",
					refresh: "codex-partial-refresh",
					expires: Date.now() + 3_600_000,
					accountId: "codex-partial-account",
				});
				// Oracle: the same fetcher from a source that stored no list.
				const unlisted = fx.make();
				register(unlisted, `${source}-unlisted`);
				const bare = found(unlisted);
				unlisted.dispose();
				const owner = fx.make();
				register(owner);
				await owner.refreshProvider(provider, "online");
				const mirror = fx.mirrorOf(owner);
				const composite = found(owner);
				const stored = storesModel(fx.cacheDbPath, fetched);
				if (arm === "offline") {
					await owner.refreshProvider(provider, "offline");
					await turns(5);
					expect({ bare, composite, stored, owner: found(owner), mirror: found(mirror) }).toEqual({
						bare: [undefined, undefined],
						composite: [special, fetched],
						stored: true,
						owner: composite,
						mirror: composite,
					});
					return;
				}
				const fresh = fx.make();
				register(fresh);
				if (arm === "hydrated") await fresh.hydrateCredentialScopedModelCaches(new Set([provider]));
				if (arm === "fresh-offline") await fresh.refreshProvider(provider, "offline");
				await turns(5);
				const cold = found(fresh);
				await fresh.refreshProvider(provider, "online");
				expect({ bare, composite, stored, cold, own: found(fresh) }).toEqual({
					bare: [undefined, undefined],
					composite: [special, fetched],
					stored: true,
					cold: bare,
					own: composite,
				});
			},
			120_000,
		);

		// Kiro's special manager and an extension's fetcher land one composite as Codex's do, and Kiro's stored lists
		// are read by the credential-scoped startup hydration. Kiro's logins keep no stored list, so neither that
		// hydration in a registry built later nor an offline refresh of the owner has a Kiro list to read: they offer
		// what a registry with no stored fetcher list offers, or keep the composite, never the fetcher's rows alone.
		// The later registry's own online pass lands both (control). If this regresses, a new session starts with the
		// extension's half of the Kiro roster, or an offline refresh drops the logins' Kiro models.
		test.each([
			["a registry built later, after its startup hydration", "hydrated"],
			["an offline refresh of the same owner", "offline"],
		] as const)(
			"a Kiro composite offers its native and fetcher slots together or neither: %s",
			async (_title, arm) => {
				const provider = "kiro";
				const source = "ext://model-registry-pass-evidence-kiro";
				const native = "kiro-partial-native";
				const fetched = "kiro-partial-fetched";
				const limits = { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 };
				// Every login the manager lists (the stored login and the registration's key) is served the native row.
				const fx = await fixture(`kiro-partial-${arm}`, async () =>
					Response.json({ models: [{ modelId: native, tokenLimits: limits }] }),
				);
				// The registration's key is a Kiro key, since the manager also lists a key that belongs to no login.
				const extensionKey = encodeKiroCredential({ kind: "api_key", token: "ksk_partial", region: "us-east-1" });
				const register = (registry: ModelRegistry, from = source) =>
					registry.registerProvider(
						provider,
						{
							api: "kiro-api",
							apiKey: extensionKey,
							fetchDynamicModels: async () => [{ ...definition, id: fetched }],
						},
						from,
					);
				const found = (registry: ModelRegistry) => [native, fetched].map(id => registry.find(provider, id)?.id);
				await fx.authStorage.credentials.set(provider, {
					type: "oauth",
					access: "kiro-partial-access",
					refresh: "kiro-partial-refresh",
					expires: Date.now() + 3_600_000,
					accountId: "kiro-partial-login",
					region: "us-east-1",
				});
				// Oracle: the same fetcher from a source that stored no list.
				const unlisted = fx.make();
				register(unlisted, `${source}-unlisted`);
				const bare = found(unlisted);
				unlisted.dispose();
				const owner = fx.make();
				register(owner);
				await owner.refreshProvider(provider, "online");
				const composite = found(owner);
				const stored = storesModel(fx.cacheDbPath, fetched);
				if (arm === "offline") {
					await owner.refreshProvider(provider, "offline");
					await turns(5);
					expect({ bare, composite, stored, owner: found(owner) }).toEqual({
						bare: [undefined, undefined],
						composite: [native, fetched],
						stored: true,
						owner: composite,
					});
					return;
				}
				const fresh = fx.make();
				register(fresh);
				await fresh.hydrateCredentialScopedModelCaches(new Set([provider]));
				await turns(5);
				const hydrated = found(fresh);
				await fresh.refreshProvider(provider, "online");
				expect({ bare, composite, stored, hydrated, own: found(fresh) }).toEqual({
					bare: [undefined, undefined],
					composite: [native, fetched],
					stored: true,
					hydrated: bare,
					own: composite,
				});
			},
			120_000,
		);
	});

	describe("configured work a move left behind", () => {
		// A configured entry's pass that a reload or a registration moved answers for nothing, so it is no work in
		// flight: the startup check that rules out a native judge answers as a registry built in the moved state does,
		// though the moved pass's key command still runs. Input: Verda's entry names a `!command` key, a pass waits for
		// the command, and then the file names a literal key with no stored list (the registry reloads it), or a
		// registration gives the entry a literal key; no pass starts. Control: the same reload with no pass asked. If
		// this regresses, a session whose entry moved while a key command ran cannot rule the judge out until the old
		// command prints, and runs the slow startup matcher.
		test.each([
			["a reload while a pass still waits for the old key's command", "held", "reload"],
			["a registration while a pass still waits for the old key's command", "held", "register"],
			["a reload with no pass asked", "idle", "reload"],
		] as const)(
			"the native-judge startup check sees no configured pass a move left behind: %s",
			async (_title, step, move) => {
				const provider = "verda";
				const name = `moved-judge-${step}-${move}`;
				const address = `https://${name}.example.invalid/v1`;
				const literal = `${name}-key`;
				const source = "ext://model-registry-pass-evidence-moved-judge";
				const fx = await fixture(name, async (input, init) =>
					toRequest(input, init).url.startsWith(`${address}/models`)
						? Response.json({ data: [{ id: `${name}-listed` }], has_more: false })
						: new Response("", { status: 404 }),
				);
				fx.maskEnvKeys();
				const held = heldKey(fx.dir, "moved-judge");
				configuredEntry(fx.modelsPath, provider, address, held.command);
				const canRuleOut = (registry: ModelRegistry) => registry.canRuleOutNativeJudgeAtStartup(isJudgmentApi);
				const owner = fx.make();
				const pass = step === "held" ? owner.refreshDiscoverableProviders([provider], "online") : undefined;
				const waiting = step === "idle" || (await until(held.waits));
				await turns(20);
				if (move === "register") {
					owner.registerProvider(provider, { apiKey: literal }, source);
				} else {
					// The reload: the file now names a literal key, read when another provider's removal reloads it.
					configuredEntry(fx.modelsPath, provider, address, literal, true);
					const other = "moved-judge-other";
					const otherSource = `${source}-other`;
					owner.registerProvider(other, { baseUrl: "https://moved-judge-other.example.invalid/v1" }, otherSource);
					owner.unregisterProvider(other);
				}
				await turns(20);
				const atMove = await canRuleOut(owner);
				// Oracle: a registry built in the moved state.
				const fresh = fx.make();
				if (move === "register") fresh.registerProvider(provider, { apiKey: literal }, source);
				const expected = await canRuleOut(fresh);
				held.release(literal);
				await pass;
				expect({ waiting, expected, atMove }).toEqual({ waiting: true, expected: true, atMove: true });
			},
			120_000,
		);
	});

	describe("a key re-check that moves keep interrupting", () => {
		// A key re-check settles the latest observation. While it waits for the key, a registration that gives the
		// fetcher a new version (the same source, address and key) interrupts the try, and the check tries again. Once
		// the registrations stop, the same key gives the hidden stored roster back with no listing, in the owner and
		// its mirror, as a registry built with the stored list offers it, and the auth wait ends only after that. Two,
		// three and five interruptions, one per try; none is the control. If this regresses, a session that registers
		// its extension again while a key command runs loses the stored roster of a key that never changed, and the
		// auth wait says the key has settled.
		test.each([
			["no registration while it waits", 0],
			["two registrations, one per try", 2],
			["three registrations, one per try", 3],
			["five registrations, one per try", 5],
		] as const)(
			"a same-key re-check that new fetcher versions interrupt gives the roster back once they stop: %s",
			async (_title, moves) => {
				const fx = await fixture(`recheck-moves-${moves}`);
				const provider = "opencode-go";
				const source = "ext://model-registry-pass-evidence-recheck";
				const key = `recheck-moves-${moves}-key`;
				const listed = `${key}-listed`;
				let lists = 0;
				const register = (registry: ModelRegistry) =>
					registry.registerProvider(
						provider,
						{
							api: "openai-responses",
							apiKey: key,
							fetchDynamicModels: async apiKey => {
								lists++;
								return [{ ...definition, id: `${apiKey}-listed` }];
							},
						},
						source,
					);
				const offered = (registry: ModelRegistry) =>
					registry
						.getAll()
						.filter(model => model.provider === provider)
						.map(model => model.id)
						.sort();
				const lister = fx.make();
				register(lister);
				await lister.refreshRuntimeProviders("online");
				lister.dispose();
				// Oracle: a registry built with the stored list, which reads it with no request. It is built before the
				// key event, because a registration puts its key in the config tier the event changes.
				const restarted = fx.make();
				register(restarted);
				const expected = offered(restarted);
				restarted.dispose();
				const owner = fx.make();
				register(owner);
				const mirror = fx.mirrorOf(owner);
				const stored = offered(owner);
				const gates = peekGates(fx.authStorage, provider);
				if (moves > 0) gates.hold();
				// A config key whose command prints the same key: the fetcher's roster may have moved until it resolves.
				fx.authStorage.keys.setConfig(provider, scriptKey(`process.stdout.write(${JSON.stringify(key)})`));
				let done = false;
				const wait = settled(owner).then(() => {
					done = true;
				});
				let interrupted = 0;
				while (interrupted < moves) {
					await until(() => gates.pending() > 0 || done);
					if (gates.pending() === 0) break;
					register(owner);
					if (interrupted === moves - 1) gates.stop();
					gates.releaseAll();
					interrupted++;
				}
				gates.stop();
				gates.releaseAll();
				await wait;
				await settled(owner);
				await turns(5);
				expect({ stored, expected: expected.includes(listed) }).toEqual({ stored: expected, expected: true });
				expect({ interrupted, owner: offered(owner), mirror: offered(mirror), lists }).toEqual({
					interrupted: moves,
					owner: expected,
					mirror: expected,
					lists: 1,
				});
			},
			120_000,
		);
	});

	describe("hydration joins", () => {
		const provider = "opencode-go";
		const source = "ext://model-registry-pass-evidence-hydration";
		const scope = new Set([provider]);
		const register = (registry: ModelRegistry, apiKey: string) =>
			registry.registerProvider(provider, { apiKey }, source);

		// Two hydrations asked in one generation, under one binding, are one hydration: the second joins the first while
		// the first one's key resolution is held, and resolves no key of its own; both end with the key's stored list.
		// If this regresses, each caller that waits for the startup hydration starts another read of the same lists.
		test("two hydrations asked in one generation share one hydration", async () => {
			const fx = await fixture("hydration-shared");
			const key = "hydration-shared-key";
			const listed = `${key}-listed`;
			storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, listed);
			const gates = peekGates(fx.authStorage, provider);
			const owner = fx.make();
			register(owner, key);
			gates.hold();
			const first = owner.hydrateCredentialScopedModelCaches(scope);
			const reached = await until(() => gates.count() > 0);
			gates.stop();
			await turns(20);
			const before = gates.asked();
			const second = owner.hydrateCredentialScopedModelCaches(scope);
			await turns(20);
			const joined = gates.asked() === before;
			gates.releaseAll();
			await Promise.all([first, second]);
			expect({ reached, joined, found: owner.find(provider, listed)?.id }).toEqual({
				reached: true,
				joined: true,
				found: listed,
			});
		}, 120_000);

		// A hydration that a key change fenced ends while the hydration that replaced it is still held. Its cleanup
		// removes only its own entry, so a third hydration asked after that, in the replacement's generation, joins the
		// replacement and resolves no key of its own; all end with the new key's stored list, as a registry built with
		// that key hydrates. If this regresses, the old hydration's cleanup drops the replacement, and the third
		// hydration reads the lists again beside it.
		test("a hydration asked after the fenced one ended joins the replacement still held", async () => {
			const fx = await fixture("hydration-third");
			const keys = ["hydration-third-one", "hydration-third-two"];
			const ids = keys.map(key => `${key}-listed`);
			for (const [index, key] of keys.entries()) {
				storeList(fx.cacheDbPath, resolveModelCacheProviderId(provider, { apiKey: key }), provider, ids[index]);
			}
			const found = (registry: ModelRegistry) => ids.map(id => registry.find(provider, id)?.id);
			const gates = peekGates(fx.authStorage, provider);
			const owner = fx.make();
			register(owner, keys[0]);
			gates.hold();
			const fenced = owner.hydrateCredentialScopedModelCaches(scope);
			const heldOld = await until(() => gates.count() === 1);
			register(owner, keys[1]);
			const current = owner.hydrateCredentialScopedModelCaches(scope);
			const replaced = await until(() => gates.count() === 2);
			gates.stop();
			gates.release(0);
			await fenced;
			await turns(20);
			const before = gates.asked();
			const third = owner.hydrateCredentialScopedModelCaches(scope);
			await turns(20);
			const joined = gates.asked() === before;
			gates.releaseAll();
			await Promise.all([current, third]);
			// Oracle: a registry built with the new key, after its hydration.
			const fresh = fx.make();
			register(fresh, keys[1]);
			await fresh.hydrateCredentialScopedModelCaches(scope);
			const expected = found(fresh);
			expect({ heldOld, replaced, joined, expected, owner: found(owner) }).toEqual({
				heldOld: true,
				replaced: true,
				joined: true,
				expected: [undefined, ids[1]],
				owner: [undefined, ids[1]],
			});
		}, 120_000);
	});
});
