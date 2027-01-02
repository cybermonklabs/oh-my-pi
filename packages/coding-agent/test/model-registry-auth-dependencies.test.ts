import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Api, FetchImpl } from "@oh-my-pi/pi-ai";
import { providerPauseReason, setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { testModel } from "./helpers/t-model-3";

/** The request a fake fetch receives, from either argument form. */
function toRequest(input: Parameters<FetchImpl>[0], init: Parameters<FetchImpl>[1]): Request {
	return input instanceof Request ? new Request(input, init) : new Request(String(input), init);
}

const OPENCODE = "opencode-go";
const COPILOT = "github-copilot";
const INCEPTION = "inception";
const VERCEL = "vercel-ai-gateway";
/** A configured provider whose key is the same command as another provider's key. */
const SHARER = "command-sharer";
const SHARER_ADDRESS = "https://command-sharer.example.invalid/v1";
const GATEWAY = "https://gateway.example/v1";
const GATEWAY_KEY = "gateway-tenant-key";

/** The environment keys of the providers these rows use; each row starts with none of them set. */
const AUTH_ENV = [
	"OPENCODE_API_KEY",
	"INCEPTION_API_KEY",
	"AI_GATEWAY_API_KEY",
	"VERCEL_AI_GATEWAY_API_KEY",
	"COPILOT_GITHUB_TOKEN",
	"STENCIL_API_KEY",
];

const notFound: FetchImpl = async () => new Response("", { status: 404 });

/** The wire form of a bearer credential, built from its parts. */
const bearer = (key: string) => ["Bearer", key].join(" ");

/** A JWT-shaped Stencil login token: the account it names is `sub`, and `iat` changes on each refresh. */
const loginToken = (sub: string, iat: number) =>
	`e30.${Buffer.from(JSON.stringify({ sub, iat })).toString("base64url")}.sig`;

/** The id of the one model a stored list for `key` holds. */
const listed = (key: string) => `${key}-listed`;

/** Lets `count` turns of the event loop run. */
async function turns(count: number): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Waits for the registry's auth re-resolution; a registry without that barrier gets event-loop turns instead. */
async function authSettled(registry: ModelRegistry): Promise<void> {
	if ("authSettled" in registry && typeof registry.authSettled === "function") await registry.authSettled();
	else await turns(20);
}

/** A `!command` key value whose output a row sets, counts and can hold. */
interface KeyCommand {
	/** The `!command` value. */
	command: string;
	/** Sets what a run that is not held prints. */
	print(value: string): void;
	/** How many times the command has run. */
	runs(): number;
	/** Makes the next run claim the hold. */
	arm(): void;
	/** Resolves once the armed run has claimed the hold. */
	entered(): Promise<void>;
	/** Gives the held run `value` as its output. */
	release(value: string): Promise<void>;
	/** Frees a run still held when a row ends early. */
	drain(): void;
}

/**
 * A `!command` value that prints the text of its key file. Once armed, its next run claims a hold: it waits on a
 * FIFO until `release` writes that run's output. `runs` counts the runs.
 */
function keyCommand(dir: string): KeyCommand {
	const [keyFile, armFile, takenFile, holdFile, runsFile] = ["key", "arm", "taken", "hold", "runs"].map(name =>
		path.join(dir, name),
	);
	if (Bun.spawnSync(["mkfifo", holdFile]).exitCode !== 0) throw new Error("mkfifo could not make the hold");
	fs.writeFileSync(keyFile, "");
	fs.writeFileSync(runsFile, "");
	const [key, arm, taken, hold, runs] = [keyFile, armFile, takenFile, holdFile, runsFile].map(file =>
		JSON.stringify(file),
	);
	const script = [
		`const fs = require("node:fs");`,
		`let held = false;`,
		`try { fs.renameSync(${arm}, ${taken}); held = true; } catch {}`,
		`fs.appendFileSync(${runs}, "x");`,
		`process.stdout.write(fs.readFileSync(held ? ${hold} : ${key}, "utf8"));`,
	].join(" ");
	/** Writes `value` to a run waiting on the hold; false when no run has it open. */
	const answer = (value: string): boolean => {
		let fd: number;
		try {
			fd = fs.openSync(holdFile, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENXIO") return false;
			throw error;
		}
		try {
			fs.writeSync(fd, value);
		} finally {
			fs.closeSync(fd);
		}
		return true;
	};
	return {
		command: `!"${process.execPath}" -e '${script}'`,
		print: (value: string) => fs.writeFileSync(keyFile, value),
		runs: () => fs.readFileSync(runsFile, "utf8").length,
		arm: () => fs.writeFileSync(armFile, ""),
		/** Resolves once the armed run has claimed the hold. */
		async entered(): Promise<void> {
			const start = performance.now();
			while (!fs.existsSync(takenFile)) {
				if (performance.now() - start > 20_000) throw new Error("the key command never started");
				await turns(1);
			}
		},
		/** Gives the held run `value` as its output. */
		async release(value: string): Promise<void> {
			const start = performance.now();
			while (!answer(value)) {
				if (performance.now() - start > 20_000) throw new Error("the held key command never read its output");
				await turns(1);
			}
		},
		/** Frees a run still held when a row ends early. */
		drain: () => {
			answer("");
		},
	};
}

describe("ModelRegistry auth dependencies", () => {
	const cleanup: Array<() => unknown> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
	});

	/** One auth store, models file, model cache and key command, and the owners a row builds on them. */
	async function fixture(name: string, answer: FetchImpl = notFound): Promise<Fixture> {
		for (const variable of AUTH_ENV) {
			const saved = process.env[variable];
			delete process.env[variable];
			cleanup.push(() => {
				if (saved === undefined) delete process.env[variable];
				else process.env[variable] = saved;
			});
		}
		const tempDir = TempDir.createSync(`@model-registry-auth-dependencies-${name}-`);
		cleanup.push(() => tempDir.remove().catch(() => {}));
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		cleanup.push(() => authStorage.close());
		const modelsPath = path.join(tempDir.path(), "models.json");
		const cacheDbPath = path.join(tempDir.path(), "models.db");
		const requests: string[] = [];
		const fetch: FetchImpl = async (input, init) => {
			requests.push(input instanceof Request ? input.url : String(input));
			return answer(input, init);
		};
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
		const key = keyCommand(tempDir.path());
		cleanup.push(key.drain);
		return { authStorage, modelsPath, cacheDbPath, tempDir, make, requests, key };
	}

	/** What `fixture` gives a row. */
	interface Fixture {
		authStorage: AuthStorage;
		modelsPath: string;
		cacheDbPath: string;
		tempDir: TempDir;
		make: () => ModelRegistry;
		requests: string[];
		key: KeyCommand;
	}

	/** Stores the OpenCode Go list `key` names, holding `listed(key)` on `api`. */
	function storeKeyList(cacheDbPath: string, key: string, api: Api = "openai-responses") {
		writeModelCache(
			resolveModelCacheProviderId(OPENCODE, { apiKey: key }),
			Date.now(),
			[testModel({ id: listed(key), provider: OPENCODE, baseUrl: "https://opencode.ai/zen/go/v1", api })],
			true,
			"",
			cacheDbPath,
		);
	}

	/** OpenCode Go whose stored API key is the key command, printing `keys[0]`, with each key's list stored. */
	async function commandKeyed(fx: Fixture, keys: readonly string[], apis: readonly Api[] = []) {
		fx.key.print(keys[0]);
		await fx.authStorage.credentials.set(OPENCODE, { type: "api_key", key: fx.key.command });
		for (const [index, key] of keys.entries()) storeKeyList(fx.cacheDbPath, key, apis[index]);
	}

	/** Each key's listed model that `registry` offers for OpenCode Go. */
	const offered = (registry: ModelRegistry, keys: readonly string[]) =>
		keys.map(key => registry.find(OPENCODE, listed(key))?.id);

	const scope = new Set([OPENCODE]);

	/** Writes models.json: `SHARER`, whose key is the fixture's key command, beside `others`. */
	function configureSharer(fx: Fixture, others: Record<string, unknown> = {}) {
		const sharer = {
			baseUrl: SHARER_ADDRESS,
			api: "openai-completions",
			apiKey: fx.key.command,
			discovery: { type: "openai-models-list" },
		};
		fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [SHARER]: sharer, ...others } }));
	}

	/** The Model Context Protocol manager's own invalidation of a server whose header is `command`. */
	async function invalidateThroughMcp(dir: string, command: string) {
		const manager = new MCPManager(dir);
		await manager.connectServers(
			{
				keyed: {
					type: "http",
					url: "https://mcp-keyed.example.invalid/mcp",
					headers: { Authorization: command },
					lazy: true,
				},
			},
			{},
		);
		await manager.disconnectAll();
	}

	describe("a key reference is a dependency of the roster it names", () => {
		// OpenCode Go's stored key and a configured provider's key name one command. When the configured provider's
		// commands are invalidated (as its 401 retry does) while OpenCode Go's hydration still waits on the command's
		// output, that output is a stale answer. Input: the command prints key one; the hydration's run of it is held;
		// the key file then holds key two (or still key one); the configured provider's commands are invalidated; the
		// held run prints key one. Expected: with key two, once the owner settles it offers none of key one's list,
		// and a hydration then offers key two's stored list with no request; with key one again, key one's list stays
		// offered. If this regresses, a session offers the models of a key its command no longer prints, after another
		// provider refreshed that command.
		test.each([
			["the command then prints another key", "changed"],
			["the command still prints the same key", "same"],
		] as const)(
			"a held stored command key invalidated through another provider lands no stale list: %s",
			async (_title, change) => {
				const fx = await fixture("held-sharer");
				const keys = ["held-sharer-one", "held-sharer-two"];
				configureSharer(fx);
				await commandKeyed(fx, keys);
				const owner = fx.make();
				fx.key.arm();
				const hydration = owner.hydrateCredentialScopedModelCaches(scope);
				await fx.key.entered();
				fx.key.print(change === "changed" ? keys[1] : keys[0]);
				owner.invalidateCommandConfigs(SHARER);
				await fx.key.release(keys[0]);
				await hydration;
				await authSettled(owner);
				if (change === "same") {
					expect({ offered: offered(owner, keys), requests: fx.requests }).toEqual({
						offered: [listed(keys[0]), undefined],
						requests: [],
					});
					return;
				}
				expect(owner.find(OPENCODE, listed(keys[0]))?.id).toBeUndefined();
				await owner.hydrateCredentialScopedModelCaches(scope);
				expect({ offered: offered(owner, keys), requests: fx.requests }).toEqual({
					offered: [undefined, listed(keys[1])],
					requests: [],
				});
			},
			120_000,
		);

		// The Model Context Protocol manager drops the cached output of its servers' header commands when it
		// disconnects them (`/mcp reload`). A command that is also OpenCode Go's stored key then moves OpenCode Go's
		// roster when it prints another key. Input: a hydration lands key one's list; the key file then holds key two
		// (or still key one); a manager whose server header is the same command disconnects. Expected: with key two,
		// once the owner settles it offers none of key one's list, and a hydration offers key two's stored list with no
		// request; with key one, key one's list stays offered with no request. If this regresses, after `/mcp reload`
		// a session keeps offering the models of a key its command no longer prints.
		test.each([
			["the command then prints another key", "changed"],
			["the command still prints the same key", "same"],
		] as const)(
			"a stored command key invalidated by the Model Context Protocol manager moves OpenCode Go's roster: %s",
			async (_title, change) => {
				const fx = await fixture("mcp-settled");
				const keys = ["mcp-settled-one", "mcp-settled-two"];
				await commandKeyed(fx, keys);
				const owner = fx.make();
				await owner.hydrateCredentialScopedModelCaches(scope);
				expect(offered(owner, keys)).toEqual([listed(keys[0]), undefined]);
				if (change === "changed") fx.key.print(keys[1]);
				await invalidateThroughMcp(fx.tempDir.path(), fx.key.command);
				await authSettled(owner);
				if (change === "same") {
					expect({ offered: offered(owner, keys), requests: fx.requests }).toEqual({
						offered: [listed(keys[0]), undefined],
						requests: [],
					});
					return;
				}
				expect(owner.find(OPENCODE, listed(keys[0]))?.id).toBeUndefined();
				await owner.hydrateCredentialScopedModelCaches(scope);
				expect({ offered: offered(owner, keys), requests: fx.requests }).toEqual({
					offered: [undefined, listed(keys[1])],
					requests: [],
				});
			},
			120_000,
		);

		// A stored key command that prints nothing leaves OpenCode Go with no key, and the command backs off before it
		// runs again. A later preparation runs it again once the backoff has passed, with no auth event in between.
		// Input: the command prints nothing; a hydration runs; the key file then holds a key; a hydration inside the
		// backoff, then one after it. Expected: no list and no new run inside the backoff; after it, the key's stored
		// list with no request. If this regresses, a key helper that failed once leaves the provider without models
		// until the user logs in again.
		test("a stored command key that printed nothing is run again once its backoff has passed", async () => {
			const fx = await fixture("backoff");
			const key = "backoff-key";
			await fx.authStorage.credentials.set(OPENCODE, { type: "api_key", key: fx.key.command });
			storeKeyList(fx.cacheDbPath, key);
			cleanup.push(() => setSystemTime());
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(scope);
			const runs = fx.key.runs();
			expect({ offered: owner.find(OPENCODE, listed(key))?.id, ran: runs > 0 }).toEqual({
				offered: undefined,
				ran: true,
			});
			fx.key.print(key);
			await owner.hydrateCredentialScopedModelCaches(scope);
			expect({ offered: owner.find(OPENCODE, listed(key))?.id, runs: fx.key.runs() }).toEqual({
				offered: undefined,
				runs,
			});
			setSystemTime(new Date(Date.now() + 31_000));
			await owner.hydrateCredentialScopedModelCaches(scope);
			expect({ offered: owner.find(OPENCODE, listed(key))?.id, requests: fx.requests }).toEqual({
				offered: listed(key),
				requests: [],
			});
		}, 120_000);
	});

	describe("the dependency tracker outlives a second owner and covers headers", () => {
		// Two owners can share one auth store (a second session in one process). A key command the first owner
		// resolves after the second was built is still the first owner's dependency. Input: two owners on one store;
		// the first hydrates key one's list; the key file then holds key two (or still key one); the Model Context
		// Protocol manager invalidates the command. Expected: with key two, once it settles the first owner offers none
		// of key one's list, and a hydration offers key two's list with no request; with key one, the list stays. If
		// this regresses, opening a second session stops the first from following its key command.
		test.each([
			["the command then prints another key", "changed"],
			["the command still prints the same key", "same"],
		] as const)(
			"the first of two owners on one auth store follows a key command it resolved after the second was built: %s",
			async (_title, change) => {
				const fx = await fixture("two-owners");
				const keys = ["two-owners-one", "two-owners-two"];
				await commandKeyed(fx, keys);
				const first = fx.make();
				const second = fx.make();
				await first.hydrateCredentialScopedModelCaches(scope);
				expect(offered(first, keys)).toEqual([listed(keys[0]), undefined]);
				if (change === "changed") fx.key.print(keys[1]);
				await invalidateThroughMcp(fx.tempDir.path(), fx.key.command);
				await authSettled(first);
				await authSettled(second);
				if (change === "same") {
					expect({ offered: offered(first, keys), requests: fx.requests }).toEqual({
						offered: [listed(keys[0]), undefined],
						requests: [],
					});
					return;
				}
				expect(first.find(OPENCODE, listed(keys[0]))?.id).toBeUndefined();
				await first.hydrateCredentialScopedModelCaches(scope);
				expect({ offered: offered(first, keys), requests: fx.requests }).toEqual({
					offered: [undefined, listed(keys[1])],
					requests: [],
				});
			},
			120_000,
		);

		// A configured entry can use a command only in a header of its model list request (a tenant token), with a
		// literal key. That header's command is a dependency of the list its pass lands. Input: the entry's pass sends
		// the header with value one and its answer is held; the key file then holds value two (or still value one);
		// another provider whose key is the same command has its commands invalidated; the answer, listing value one's
		// model, arrives. Expected: with value two, once the owner settles it offers none of value one's model, and an
		// online refresh then lists value two's model; with value one, value one's model is offered. If this regresses,
		// a tenant token that changed while the list was in flight leaves the session offering the old tenant's models.
		test.each([
			["the command then prints another value", "changed"],
			["the command still prints the same value", "same"],
		] as const)(
			"a configured list held while its header command is invalidated lands no stale list: %s",
			async (_title, change) => {
				const tenant = "header-tenant";
				const address = "https://header-tenant.example.invalid/v1";
				const values = ["header-one", "header-two"];
				const ids = values.map(value => `tenant-${value}`);
				const entered = Promise.withResolvers<void>();
				const held = Promise.withResolvers<void>();
				let holding = true;
				const asked: (string | null)[] = [];
				const fx = await fixture("header-only", async (input, init) => {
					const request = toRequest(input, init);
					if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
					const value = request.headers.get("x-tenant-token");
					asked.push(value);
					if (holding) {
						holding = false;
						entered.resolve();
						await held.promise;
					}
					return Response.json({ data: [{ id: `tenant-${value}` }], has_more: false });
				});
				configureSharer(fx, {
					[tenant]: {
						baseUrl: address,
						api: "openai-completions",
						apiKey: "header-tenant-literal",
						headers: { "x-tenant-token": fx.key.command },
						discovery: { type: "openai-models-list" },
					},
				});
				fx.key.print(values[0]);
				const owner = fx.make();
				const found = () => ids.map(id => owner.find(tenant, id)?.id);
				const pass = owner.refreshDiscoverableProviders([tenant], "online");
				try {
					await Promise.race([entered.promise, pass]);
					expect(asked).toEqual([values[0]]);
					fx.key.print(change === "changed" ? values[1] : values[0]);
					owner.invalidateCommandConfigs(SHARER);
				} finally {
					held.resolve();
				}
				await pass;
				await authSettled(owner);
				if (change === "same") {
					expect(found()).toEqual([ids[0], undefined]);
					return;
				}
				expect(owner.find(tenant, ids[0])?.id).toBeUndefined();
				await owner.refreshDiscoverableProviders([tenant], "online");
				expect(found()).toEqual([undefined, ids[1]]);
			},
			120_000,
		);
	});

	describe("a pass records which requests used a header command", () => {
		const tenantModel = (tenant: string) => `anthropic/claude-${tenant}-4172`;
		const tenantRow = (tenant: string) => ({
			id: tenantModel(tenant),
			tags: ["tool-use"],
			context_window: 100_000,
			max_tokens: 5_000,
		});

		/**
		 * The gateway's model list: the configured key is refused with 401 unless `acceptsKey` (then it lists
		 * tenant one), and any other authorization lists the tenant it names.
		 */
		function gateway(asked: (string | null)[], acceptsKey: boolean): FetchImpl {
			return async (input, init) => {
				const request = toRequest(input, init);
				if (request.url.startsWith("https://catalog.stencil.so/")) return Response.json({});
				if (!request.url.startsWith(`${GATEWAY}/models`)) return new Response("", { status: 404 });
				const authorization = request.headers.get("authorization");
				asked.push(authorization);
				if (authorization === bearer(GATEWAY_KEY)) {
					return acceptsKey
						? Response.json({ data: [tenantRow("tenant-one")] })
						: new Response("", { status: 401 });
				}
				return Response.json({ data: authorization ? [tenantRow(authorization)] : [] });
			};
		}

		/** Vercel AI Gateway at the gateway, with a key and an `authorization` header that is the key command. */
		function configureGateway(fx: Fixture) {
			const entry = { baseUrl: GATEWAY, apiKey: GATEWAY_KEY, headers: { authorization: fx.key.command } };
			fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [VERCEL]: entry } }));
		}

		// Vercel AI Gateway retries its model list without the key after a 401. The first request carries the key's
		// authorization, which shadows the configured `authorization` header command; the retry carries no key, so
		// it uses the command. One used request makes the command a dependency of the pass. Input: the gateway refuses
		// the key and lists the tenant the command prints; the command then prints tenant two, and all commands are
		// invalidated. Expected: once the owner settles it offers none of tenant one's models. If this regresses, a
		// gateway whose tenant header changed keeps offering the old tenant's models.
		test("a header command one request of the pass used moves the roster when the command changes", async () => {
			const asked: (string | null)[] = [];
			const fx = await fixture("gateway-mixed", gateway(asked, false));
			configureGateway(fx);
			fx.key.print("tenant-one");
			const owner = fx.make();
			await owner.refreshProvider(VERCEL, "online");
			expect({
				asked,
				runs: fx.key.runs(),
				offered: owner.find(VERCEL, tenantModel("tenant-one"))?.id,
			}).toEqual({
				asked: [bearer(GATEWAY_KEY), "tenant-one"],
				runs: 1,
				offered: tenantModel("tenant-one"),
			});
			fx.key.print("tenant-two");
			owner.invalidateCommandConfigs();
			await authSettled(owner);
			expect(owner.find(VERCEL, tenantModel("tenant-one"))?.id).toBeUndefined();
		}, 120_000);

		// When every request of a pass carried the key's authorization, the configured `authorization` header command
		// was shadowed each time: it is no dependency, and re-resolution does not run it. Input: the gateway accepts
		// the key; the command then prints tenant two, and all commands are invalidated. Expected: the command never
		// runs, and tenant one's models stay offered. If this regresses, every invalidation runs a secret helper the
		// provider never sends, and may drop a roster that did not change.
		test("a header command every request of the pass shadowed is not run, even after an invalidation", async () => {
			const asked: (string | null)[] = [];
			const fx = await fixture("gateway-shadowed", gateway(asked, true));
			configureGateway(fx);
			fx.key.print("tenant-one");
			const owner = fx.make();
			await owner.refreshProvider(VERCEL, "online");
			expect({
				asked,
				runs: fx.key.runs(),
				offered: owner.find(VERCEL, tenantModel("tenant-one"))?.id,
			}).toEqual({ asked: [bearer(GATEWAY_KEY)], runs: 0, offered: tenantModel("tenant-one") });
			fx.key.print("tenant-two");
			owner.invalidateCommandConfigs();
			await authSettled(owner);
			expect({ runs: fx.key.runs(), offered: owner.find(VERCEL, tenantModel("tenant-one"))?.id }).toEqual({
				runs: 0,
				offered: tenantModel("tenant-one"),
			});
		}, 120_000);

		// A listing that sends a header command keeps no stored list (decision D1(b)), so a second session does not
		// start from the first session's list: it lists again, and its own pass, whose 401 retry used the command,
		// makes the command a dependency. Input: one owner lists through the key's 401 retry and stores nothing; a
		// second owner refreshes, the command then prints tenant two, and all commands are invalidated. Expected: the
		// second owner asks the gateway itself, and once it settles it offers none of tenant one's models. If this
		// regresses, a session reads a list its header command may have changed, or keeps the old tenant's models.
		test("a second session lists a header command's gateway again, and the command moves its roster", async () => {
			const asked: (string | null)[] = [];
			const fx = await fixture("gateway-cached", gateway(asked, false));
			configureGateway(fx);
			fx.key.print("tenant-one");
			const lister = fx.make();
			await lister.refreshProvider(VERCEL, "online");
			lister.dispose();
			expect(asked).toEqual([bearer(GATEWAY_KEY), "tenant-one"]);
			const owner = fx.make();
			await owner.refreshProvider(VERCEL, "online-if-uncached");
			expect(asked).toEqual([bearer(GATEWAY_KEY), "tenant-one", bearer(GATEWAY_KEY), "tenant-one"]);
			fx.key.print("tenant-two");
			owner.invalidateCommandConfigs();
			await authSettled(owner);
			expect(owner.find(VERCEL, tenantModel("tenant-one"))?.id).toBeUndefined();
		}, 120_000);
	});

	describe("a read is coupled to the selection that authorizes it", () => {
		type Probe = "lazy" | "prewarm" | "judge" | "role";
		/** Each probe is the owner's first read of OpenCode Go's roster; its answer names what it saw. */
		const probes: Record<Probe, (registry: ModelRegistry, keys: readonly string[]) => Promise<unknown>> = {
			lazy: async (registry, keys) => ({ ids: offered(registry, keys) }),
			prewarm: async (registry, keys) => {
				await registry.prewarmCatalog();
				return { ids: offered(registry, keys) };
			},
			judge: async registry => ({
				judge: await registry.canRuleOutNativeJudgeAtStartup(api => api === "openai-responses"),
			}),
			role: async (registry, keys) => {
				const answer = await registry.withStartupModelRoleCatalog(OPENCODE, new Set(keys.map(listed)), models => ({
					ids: models.map(model => model.id),
				}));
				return typeof answer === "string" ? { pending: answer } : answer;
			},
		};
		const moves = [
			["the environment key is set ahead of the stored key", "env"],
			["a login key is added ahead of the stored key", "pool"],
			["nothing moves", "unchanged"],
		] as const;
		const cases = moves.flatMap(([title, move]) =>
			(Object.keys(probes) as Probe[]).map(probe => [`${title}, then the ${probe} probe`, move, probe] as const),
		);

		// OpenCode Go's hydration resolves its stored key (a command) and lands that key's list. When the selection
		// moves to another key while that resolution is still unread, the read it authorized is stale: neither a
		// probe that is the owner's first read after the move (a lazy lookup, the catalog prewarm, the startup judge
		// check or the startup role lookup) nor the landing may offer the old key's list. Input: the command's run for
		// key one is held; the environment key is set to key two, or a login key two is added, ahead of the stored
		// key (or nothing moves); the probe runs; the held run prints key one. Expected: after a move, the probe names
		// none of key one's list, the judge check cannot rule out a native judge (key two's list holds one), the owner
		// offers none of key one's list once it settles, and a hydration offers key two's stored list with no request;
		// with nothing moved, key one's list is offered and a second hydration reuses it with no new run. If this
		// regresses, a session offers the models of a key it no longer selects, because a read it started earlier
		// finished after the change.
		test.each(cases)(
			"an unread hydration for a key that the selection left authorizes no read: %s",
			async (_title, move, probe) => {
				const fx = await fixture(`coupled-${move}-${probe}`);
				const keys = [`coupled-${probe}-one`, `coupled-${probe}-two`];
				await commandKeyed(fx, keys, ["openai-completions", "openai-responses"]);
				const owner = fx.make();
				fx.key.arm();
				const hydration = owner.hydrateCredentialScopedModelCaches(scope);
				let early: { answer: unknown } | undefined;
				let read: Promise<unknown> | undefined;
				try {
					await fx.key.entered();
					if (move === "env") process.env.OPENCODE_API_KEY = keys[1];
					if (move === "pool") {
						await fx.authStorage.credentials.set(OPENCODE, [
							{ type: "api_key", key: fx.key.command },
							{ type: "api_key", key: keys[1], source: "login" },
						]);
					}
					read = probes[probe](owner, keys);
					early = await Promise.race([read.then(answer => ({ answer })), turns(100).then(() => undefined)]);
				} finally {
					await fx.key.release(keys[0]);
				}
				const answer = early ? early.answer : await read;
				await hydration;
				await authSettled(owner);
				if (move === "unchanged") {
					expect({ offered: offered(owner, keys), requests: fx.requests }).toEqual({
						offered: [listed(keys[0]), undefined],
						requests: [],
					});
					const runs = fx.key.runs();
					await owner.hydrateCredentialScopedModelCaches(scope);
					expect({ offered: offered(owner, keys), runs: fx.key.runs(), requests: fx.requests }).toEqual({
						offered: [listed(keys[0]), undefined],
						runs,
						requests: [],
					});
					return;
				}
				expect({
					probeSawOldKey: JSON.stringify(answer).includes(listed(keys[0])),
					...(probe === "judge" && { answer }),
					offered: owner.find(OPENCODE, listed(keys[0]))?.id,
				}).toEqual({
					probeSawOldKey: false,
					...(probe === "judge" && { answer: { judge: false } }),
					offered: undefined,
				});
				await owner.hydrateCredentialScopedModelCaches(scope);
				expect({ offered: offered(owner, keys), requests: fx.requests }).toEqual({
					offered: [undefined, listed(keys[1])],
					requests: [],
				});
			},
			120_000,
		);
	});

	describe("a preparation compares the selection it finds", () => {
		/** A stored Copilot login. */
		const copilotLogin = (access: string, accountId: string, expires: number) => ({
			type: "oauth" as const,
			access,
			refresh: `${access}-refresh`,
			expires,
			accountId,
		});

		/** Stores the Copilot list the login whose access token is `token` names, holding `listed(token)`. */
		function storeCopilotList(cacheDbPath: string, token: string) {
			const base = getBundledModels(COPILOT)[0];
			if (!base) throw new Error("the bundled catalog has no Copilot model");
			writeModelCache(
				resolveModelCacheProviderId(COPILOT, { apiKey: JSON.stringify({ token }) }),
				Date.now(),
				[{ ...base, id: listed(token), requestModelId: base.id }],
				true,
				"",
				cacheDbPath,
				[base],
			);
		}

		const copilotScope = new Set([COPILOT]);
		const copilotOffered = (registry: ModelRegistry, tokens: readonly string[]) =>
			tokens.map(token => registry.find(COPILOT, listed(token))?.id);

		// An expired login is only a fallback behind a live one. When the first of two Copilot logins expires with
		// time (no auth event), the next preparation reads the live login's list. Input: two live logins, the first
		// ahead; a hydration lands the first login's list; time passes the first login's expiry; a hydration runs.
		// Expected: the second login's stored list, none of the first's, with no request. If this regresses, a session
		// keeps offering an expired login's models, and requests go to an account that no longer answers.
		test("a hydration reads the live Copilot login's list once the login ahead of it has expired", async () => {
			const fx = await fixture("copilot-expired");
			const tokens = ["copilot-expiring-token", "copilot-live-token"];
			const now = Date.now();
			await fx.authStorage.credentials.set(COPILOT, [
				copilotLogin(tokens[0], "copilot-expiring-account", now + 60_000),
				copilotLogin(tokens[1], "copilot-live-account", now + 3_600_000),
			]);
			for (const token of tokens) storeCopilotList(fx.cacheDbPath, token);
			cleanup.push(() => setSystemTime());
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(copilotScope);
			expect(copilotOffered(owner, tokens)).toEqual([listed(tokens[0]), undefined]);
			setSystemTime(new Date(now + 120_000));
			await owner.hydrateCredentialScopedModelCaches(copilotScope);
			expect({ offered: copilotOffered(owner, tokens), requests: fx.requests }).toEqual({
				offered: [undefined, listed(tokens[1])],
				requests: [],
			});
		}, 120_000);

		// A Copilot list is named by the whole access token. A silent token refresh of the same account, still
		// unexpired, raises no auth event, yet the next preparation must read the list the new token names. Input:
		// one login; a hydration lands its token's list; the login is refreshed in place with a new unexpired token;
		// a hydration runs. Expected: the new token's stored list, none of the old one's, with no request. If this
		// regresses, a refreshed Copilot login keeps the list of a token it no longer sends.
		test("a hydration reads the list of a Copilot login's silently refreshed token", async () => {
			const fx = await fixture("copilot-refresh");
			const tokens = ["copilot-token-one", "copilot-token-two"];
			const account = "copilot-refreshed-account";
			await fx.authStorage.credentials.set(COPILOT, copilotLogin(tokens[0], account, Date.now() + 3_600_000));
			for (const token of tokens) storeCopilotList(fx.cacheDbPath, token);
			const owner = fx.make();
			await owner.hydrateCredentialScopedModelCaches(copilotScope);
			expect(copilotOffered(owner, tokens)).toEqual([listed(tokens[0]), undefined]);
			await fx.authStorage.credentials.upsert(COPILOT, copilotLogin(tokens[1], account, Date.now() + 7_200_000));
			await owner.hydrateCredentialScopedModelCaches(copilotScope);
			expect({ offered: copilotOffered(owner, tokens), requests: fx.requests }).toEqual({
				offered: [undefined, listed(tokens[1])],
				requests: [],
			});
		}, 120_000);

		// A Stencil list is named by the account its login token names, not the whole token. A refreshed token of
		// the same account moves nothing. Input: a login lists; the token is replaced by a refreshed token of the same
		// account; the owner settles and a hydration runs. Expected: the list stays offered and fresh, with no second
		// request. If this regresses, each token refresh drops and refetches a roster that did not change.
		test("a refreshed Stencil token of the same account keeps its list", async () => {
			const provider = "stencil";
			const cloud = "https://stencil-auth-dependencies.example.invalid";
			const model = "zai/stencil-auth-dependencies-only";
			let asked = 0;
			const fx = await fixture("stencil-same", async input => {
				if (String(input instanceof Request ? input.url : input) !== `${cloud}/v1/models`) {
					return new Response("", { status: 404 });
				}
				asked++;
				return Response.json({ data: [{ id: model, capabilities: ["streaming"] }] });
			});
			fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [provider]: { baseUrl: cloud } } }));
			const answers = (registry: ModelRegistry) => ({
				found: registry.find(provider, model)?.id,
				stale: registry.getProviderDiscoveryState(provider)?.stale,
			});
			fx.authStorage.keys.setRuntime(provider, loginToken("alice", 1));
			const owner = fx.make();
			await owner.refreshProvider(provider, "online");
			expect(answers(owner)).toEqual({ found: model, stale: false });
			fx.authStorage.keys.setRuntime(provider, loginToken("alice", 2));
			await authSettled(owner);
			await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
			expect({ ...answers(owner), asked }).toEqual({ found: model, stale: false, asked: 1 });
		}, 120_000);
	});

	describe("missing or paused auth withdraws the roster", () => {
		// A paused provider has no usable auth, even with a runtime key set: its roster is withdrawn, a preflight
		// sends no request, and a new owner's first read offers none of its listed models; resuming it lists again.
		// Input: Inception, unpaused, with a runtime key and no stored login, lists a model; it is paused; a preflight
		// runs and a new owner is built; it is resumed and refreshed. Expected: while paused, neither owner offers the
		// listed model and no request is sent; after resuming, the model is listed again with one more request. If
		// this regresses, a paused provider's models stay offered, and choosing one fails at request time.
		test("a paused provider with a runtime key and no login offers no listed model until it is resumed", async () => {
			const models = "https://api.inceptionlabs.ai/v1/models";
			const model = "mercury-listed-4172";
			let asked = 0;
			const fx = await fixture("paused", async (input, init) => {
				const request = toRequest(input, init);
				if (!request.url.startsWith(models)) return new Response("", { status: 404 });
				asked++;
				return Response.json({ data: [{ id: model, supported_endpoints: ["chat.completions"] }] });
			});
			cleanup.push(() => setUnpausedProviders([]));
			setUnpausedProviders([INCEPTION]);
			fx.authStorage.keys.setRuntime(INCEPTION, "inception-runtime-key");
			const owner = fx.make();
			await owner.refreshProvider(INCEPTION, "online");
			expect({ offered: owner.find(INCEPTION, model)?.id, asked }).toEqual({ offered: model, asked: 1 });
			setUnpausedProviders([]);
			expect(providerPauseReason(INCEPTION)).toBeDefined();
			await authSettled(owner);
			await owner.refreshProvider(INCEPTION, "online");
			const fresh = fx.make();
			expect({ owner: owner.find(INCEPTION, model)?.id, fresh: fresh.find(INCEPTION, model)?.id, asked }).toEqual({
				owner: undefined,
				fresh: undefined,
				asked: 1,
			});
			setUnpausedProviders([INCEPTION]);
			await authSettled(owner);
			await owner.refreshProvider(INCEPTION, "online");
			expect({ offered: owner.find(INCEPTION, model)?.id, asked }).toEqual({ offered: model, asked: 2 });
		}, 120_000);

		// A configured entry with `auth: none` is intentionally keyless: it lists with no authorization, and a paused
		// auth-backed provider changes nothing for it. Input: a keyless entry with a model list, while Inception is
		// paused. Expected: an online refresh lists its model, and the request carries no authorization. If this
		// regresses, keyless local servers lose their models whenever a provider is paused.
		test("a keyless configured entry lists while an auth-backed provider is paused", async () => {
			const provider = "keyless-listing";
			const address = "https://keyless-listing.example.invalid/v1";
			const model = "keyless-listing-model";
			const asked: (string | null)[] = [];
			const fx = await fixture("keyless", async (input, init) => {
				const request = toRequest(input, init);
				if (!request.url.startsWith(`${address}/models`)) return new Response("", { status: 404 });
				asked.push(request.headers.get("authorization"));
				return Response.json({ data: [{ id: model }], has_more: false });
			});
			const entry = {
				baseUrl: address,
				api: "openai-completions",
				auth: "none",
				discovery: { type: "openai-models-list" },
			};
			fs.writeFileSync(fx.modelsPath, JSON.stringify({ providers: { [provider]: entry } }));
			expect(providerPauseReason(INCEPTION)).toBeDefined();
			const owner = fx.make();
			await owner.refreshDiscoverableProviders([provider], "online");
			expect({ offered: owner.find(provider, model)?.id, asked }).toEqual({ offered: model, asked: [null] });
		}, 120_000);
	});
});
