import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { authService } from "../../src/thread/services/auth";
import type { ConfiguredMirrorProbe, RosterAnswers } from "../fixtures/model-registry-configured-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const WORKER_URL = new URL("../fixtures/model-registry-configured-worker.ts", import.meta.url);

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

/** Main batches changes per microtask; let that flush post them ahead of the next probe call. */
async function flushToMirrors(): Promise<void> {
	await Promise.resolve();
}

/** What `registry` offers of `provider`, as the fixture's `rosterAnswers` reads it on a mirror. */
function rosterAnswers(registry: ModelRegistry, provider: string, ids: readonly string[]): RosterAnswers {
	const ofProvider = (models: readonly { provider: string; id: string }[]) =>
		models.filter(model => model.provider === provider).map(model => model.id);
	return {
		available: ofProvider(registry.getAvailable()),
		direct: ofProvider(registry.getAvailableForProviders(new Set([provider]))),
		found: ids.map(id => registry.find(provider, id)?.id),
	};
}

/** A row `id` of `provider` at `baseUrl`. */
function row(id: string, provider: string, baseUrl: string, api: "openai-completions" | "openai-responses") {
	return buildModel({
		id,
		name: `Model ${id}`,
		provider,
		baseUrl,
		api,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
		maxTokens: 4_096,
	});
}

/** The name of the stored list that holds a row `id`, whatever name it has; undefined when none does. */
function storedLocator(cacheDbPath: string, id: string): string | undefined {
	const db = new Database(cacheDbPath, { readonly: true });
	try {
		const rows = db
			.query<{ provider_id: string; models: string }, []>("SELECT provider_id, models FROM model_cache")
			.all();
		return rows.find(entry => entry.models.includes(JSON.stringify(id)))?.provider_id;
	} finally {
		db.close();
	}
}

describe("worker model registry mirror of configured and private stored reads", () => {
	let dir = "";
	let authStorage: AuthStorage;
	let modelsPath = "";
	let cacheDbPath = "";
	let worker: ServiceWorker<ConfiguredMirrorProbe>;
	let probe: ConfiguredMirrorProbe;
	const cleanup: Array<() => unknown> = [];

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-registry-configured-worker-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		authStorage = createInMemoryAuthStorage();
		modelsPath = path.join(dir, "models.yml");
		cacheDbPath = path.join(dir, "models.db");
		fs.writeFileSync(modelsPath, "providers: {}\n");
		worker = await startServiceWorker<ConfiguredMirrorProbe>(WORKER_URL, [authService]);
		probe = worker.probe;
	});

	afterEach(async () => {
		for (const step of cleanup.splice(0).reverse()) await step();
		await worker.stop();
		authStorage.close();
		removeSyncWithRetries(dir);
	});

	/** A main-thread registry on the row's stores, disposed when the row ends. */
	function make(fetch?: FetchImpl): ModelRegistry {
		const registry = new ModelRegistry(authStorage, modelsPath, { cacheDbPath, fetch });
		cleanup.push(() => registry.dispose());
		return registry;
	}

	/** A worker started now, with its own mirror of each registry it is asked about; stopped when the row ends. */
	async function lateWorker(): Promise<ConfiguredMirrorProbe> {
		const late = await startServiceWorker<ConfiguredMirrorProbe>(WORKER_URL, [authService]);
		cleanup.push(() => late.stop());
		return late.probe;
	}

	// A configured entry's stored list is named from its address (and, where the provider has a full-key helper, its
	// key), which stay on main: only main reads it, and a worker takes main's read. An earlier session's pass stored
	// the entry's list; main reads it at startup, before any pass of its own. The stored list is then replaced by
	// one with another model (a poisoned copy). An existing worker and a worker started later build their mirrors
	// after that. Both must answer as main did, with no request, and neither may open the entry's list. Control: a
	// registry built on main after the change reads the poisoned copy, so a worker that read it would show it. If
	// this regresses, a worker reads a list named from main's private address or key at startup, and offers rows
	// main never read.
	it.each([
		["a keyless entry", "keyless"],
		["an entry with a literal key", "keyed"],
	] as const)(
		"workers take main's read of a warm configured list and read no configured list themselves: %s",
		async (_title, kind) => {
			// Bifrost has a full-key helper, so its entry's list is named by its key (decision D1(a)).
			const provider = kind === "keyed" ? "bifrost" : "configured-warm";
			const address = `https://configured-warm-${kind}.example.invalid/v1`;
			const listed = `configured-warm-${kind}-listed`;
			const poison = `configured-warm-${kind}-poison`;
			const ids = [listed, poison];
			let requests = 0;
			const fetch: FetchImpl = async input => {
				if (!urlOf(input).startsWith(`${address}/models`)) return new Response("", { status: 404 });
				requests++;
				return Response.json({ data: [{ id: listed }], has_more: false });
			};
			const auth = kind === "keyed" ? { apiKey: "configured-warm-key" } : { auth: "none" };
			const entry = {
				baseUrl: address,
				api: "openai-completions",
				...auth,
				discovery: { type: "openai-models-list" },
			};
			fs.writeFileSync(modelsPath, JSON.stringify({ providers: { [provider]: entry } }));
			// An earlier session's pass stores the entry's list.
			const earlier = make(fetch);
			await earlier.refreshDiscoverableProviders([provider], "online");
			expect({ requests, found: earlier.find(provider, listed)?.id }).toEqual({ requests: 1, found: listed });
			const owner = make(fetch);
			const mainAnswers = rosterAnswers(owner, provider, ids);
			expect(mainAnswers.found).toEqual([listed, undefined]);
			const locator = storedLocator(cacheDbPath, listed);
			expect(locator).toBeDefined();
			writeModelCache(
				locator ?? "",
				Date.now(),
				[row(poison, provider, address, "openai-completions")],
				true,
				"",
				cacheDbPath,
			);
			const control = make(fetch);
			expect(rosterAnswers(control, provider, ids).found).toEqual([undefined, poison]);
			await flushToMirrors();
			const late = await lateWorker();
			const answers = {
				main: rosterAnswers(owner, provider, ids),
				worker: await probe.rosterAnswers(owner, provider, ids),
				late: await late.rosterAnswers(owner, provider, ids),
				requests,
			};
			const opened = {
				worker: (await probe.storedReads()).includes(locator ?? ""),
				late: (await late.storedReads()).includes(locator ?? ""),
			};
			expect({ ...answers, opened }).toEqual({
				main: mainAnswers,
				worker: mainAnswers,
				late: mainAnswers,
				requests: 1,
				opened: { worker: false, late: false },
			});
		},
		120_000,
	);

	// A built-in provider's list can be named by a key the registry learns only by resolving it (a stored key, or a
	// runtime key): until then the list is unknown, and a read proves nothing. Main then prepares the provider by
	// itself, with no hydration asked: it resolves the key and reads the stored list it names, with no request, and
	// main, an existing worker and a worker started later offer it. OpenCode Go's key is set that way, before main
	// starts or after it (a later proof miss, which main prepares the same way), and the list that key names is
	// stored. If this regresses, a session whose key is stored or set at runtime never offers the provider's stored
	// models until a hydration or a refresh runs.
	it.each([
		["a stored key", "stored"],
		["a runtime key", "runtime"],
		["a runtime key set after main starts", "late"],
	] as const)(
		"main prepares a built-in provider whose key resolves only asynchronously, and workers follow it: %s",
		async (_title, kind) => {
			const provider = "opencode-go";
			const value = `async-key-${kind}-value`;
			const current = `async-key-${kind}-current`;
			const ids = [current];
			let requests = 0;
			const fetch: FetchImpl = async () => {
				requests++;
				return new Response("", { status: 404 });
			};
			const env = process.env.OPENCODE_API_KEY;
			delete process.env.OPENCODE_API_KEY;
			cleanup.push(() => {
				if (env === undefined) delete process.env.OPENCODE_API_KEY;
				else process.env.OPENCODE_API_KEY = env;
			});
			writeModelCache(
				resolveModelCacheProviderId(provider, { apiKey: value }),
				Date.now(),
				[row(current, provider, "https://opencode.ai/zen/go/v1", "openai-responses")],
				true,
				"",
				cacheDbPath,
			);
			if (kind === "stored") await authStorage.credentials.set(provider, { type: "api_key", key: value });
			if (kind === "runtime") authStorage.keys.setRuntime(provider, value);
			const owner = make(fetch);
			if (kind === "late") authStorage.keys.setRuntime(provider, value);
			const during = rosterAnswers(owner, provider, ids).found;
			await until(() => owner.find(provider, current) !== undefined);
			await flushToMirrors();
			const mainAnswers = rosterAnswers(owner, provider, ids);
			const late = await lateWorker();
			const answers = {
				during,
				main: mainAnswers.found,
				worker: await probe.rosterAnswers(owner, provider, ids),
				late: await late.rosterAnswers(owner, provider, ids),
			};
			// Control: a hydration asked now reads the planted list with no request, so the list is readable and only
			// a missing preparation can leave main without it.
			await owner.hydrateCredentialScopedModelCaches(new Set([provider]));
			const hydrated = owner.find(provider, current) !== undefined;
			expect({ ...answers, requests, hydrated }).toEqual({
				during: [undefined],
				main: [current],
				worker: mainAnswers,
				late: mainAnswers,
				requests: 0,
				hydrated: true,
			});
		},
		120_000,
	);

	// A worker reads only a stored list it may read (a vendor's own list); main reads each private list and
	// publishes what it read. The catalog prewarm is a read too. An earlier session stored anthropic's list at a
	// private gateway, which main registers; a worker's first call on main's registry runs its catalog prewarm.
	// Expected: the prewarm opens no private list. Control: the same prewarm opens OpenAI's own list, so the probe
	// sees the reads it makes. If this regresses, a worker's prewarm opens a list named from main's private address.
	it("a worker's catalog prewarm opens no private stored list", async () => {
		const provider = "anthropic";
		const listed = "claude-sonnet-4-5";
		const gatewayOnly = "claude-private-prewarm-only";
		const gateway = "https://private-prewarm.example.invalid/v1";
		const source = "ext://model-registry-configured-worker-private-prewarm";
		let requests = 0;
		const fetch: FetchImpl = async input => {
			if (!urlOf(input).startsWith(`${gateway}/models`)) return new Response("", { status: 404 });
			requests++;
			return Response.json({ data: [{ id: listed }, { id: gatewayOnly }], has_more: false });
		};
		const register = (registry: ModelRegistry) =>
			registry.registerProvider(
				provider,
				{ api: "anthropic-messages", baseUrl: gateway, apiKey: "prewarm-key" },
				source,
			);
		const earlier = make(fetch);
		register(earlier);
		await earlier.refreshProvider(provider, "online");
		expect(requests).toBe(1);
		const locator = storedLocator(cacheDbPath, gatewayOnly);
		expect(locator).toBeDefined();
		const owner = make(fetch);
		register(owner);
		await flushToMirrors();
		const reads = await probe.prewarmReads(owner);
		expect({
			vendorRead: reads.includes(resolveModelCacheProviderId("openai")),
			privateRead: reads.includes(locator ?? ""),
			requests,
		}).toEqual({ vendorRead: true, privateRead: false, requests: 1 });
	}, 120_000);
});
