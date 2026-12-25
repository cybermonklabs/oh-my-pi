import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import * as path from "node:path";
import { type Api, Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getModelCacheWriteStats, readModelCache, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { fingerprintStaticModels } from "@oh-my-pi/pi-catalog/model-manager";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { writeThinkingCapability } from "@oh-my-pi/pi-catalog/thinking-capability";
import { encodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import {
	ModelRegistry,
	type ModelRegistryMirrorBatch,
	type ProviderConfigInput,
} from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Local servers and cloud routes a test host cannot reach; disabled so that no discovery pass probes them. */
const UNREACHABLE = ["amazon-bedrock", "bedrock-mantle", "ollama", "llama.cpp", "lm-studio"];

/** A models.yml provider on a loopback port: one fixed model, never fetched. */
const loopback = {
	baseUrl: "http://127.0.0.1:9/anthropic",
	auth: "apiKey",
	api: "anthropic-messages",
	apiKey: "local",
	models: [
		{
			id: "loopback-model",
			name: "Loopback model",
			reasoning: false,
			input: ["text"],
			contextWindow: 200000,
			maxTokens: 8000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	],
};

const loopbackSettings = () =>
	Settings.isolated({
		enabledModels: ["loopback/*"],
		disabledProviders: [...UNREACHABLE, "google", "google-vertex"],
	});

/**
 * Settings whose `disabledProviders` sits in the user's layer, where a settings edit writes it. A runtime
 * override (`Settings.isolated({ disabledProviders })`) would outrank every later edit.
 */
function userSettings(disabledProviders: readonly string[]): Settings {
	const settings = Settings.isolated();
	cfgDisabledProviders.set(settings, [...disabledProviders]);
	return settings;
}

const gateway = "landing-gateway";

/** An extension provider whose endpoint lists `served`. */
const gatewayConfig = (served: readonly string[]): ProviderConfigInput => ({
	baseUrl: "https://landing.example.com/v1",
	apiKey: "LANDING_KEY",
	api: "openai-completions",
	fetchDynamicModels: async () =>
		served.map(id => ({
			id,
			name: id,
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		})),
});

/** A models.yml provider whose one model's thinking dialect is unverified until a probe learns it. */
const customThinking = {
	baseUrl: "https://custom.example/v1",
	apiKey: "TEST_KEY",
	api: "openai-completions",
	models: [{ id: "unknown-local" }],
};

/** Variables that fill a Vertex `{project}`/`{location}` URL template. */
const VERTEX_ENV = [
	"GOOGLE_CLOUD_PROJECT",
	"GCP_PROJECT",
	"GCLOUD_PROJECT",
	"GOOGLE_VERTEX_LOCATION",
	"GOOGLE_CLOUD_LOCATION",
	"VERTEX_LOCATION",
];

/** A Vertex partner row addressed by a URL template, offered only while a project and location are set. */
const VERTEX_OPUS = "claude-opus-4-8@default";

/** Numbers each distinct catalog revision in the order first seen, so a failed assertion prints a number. */
function revisions(registry: ModelRegistry): () => number {
	const seen = new Map<object, number>();
	return () => {
		const revision = registry.catalogRevision;
		let number = seen.get(revision);
		if (number === undefined) {
			number = seen.size + 1;
			seen.set(revision, number);
		}
		return number;
	};
}

/** The providers of `models` in list order, one entry per run of rows. */
function providerOrder(models: readonly Model<Api>[]): string[] {
	const order: string[] = [];
	for (const model of models) {
		if (order.at(-1) !== model.provider) order.push(model.provider);
	}
	return order;
}

/** Every reader's answer for `provider/id`, reduced to the provider order and the provider's ids and names. */
function readers(registry: ModelRegistry, provider: string, id: string) {
	const rows = (models: readonly Model<Api>[]) =>
		models.filter(model => model.provider === provider).map(model => `${model.id}: ${model.name}`);
	const all = registry.getAll("all");
	return {
		order: providerOrder(all),
		all: rows(all),
		chat: rows(registry.getAll()),
		available: rows(registry.getAvailable()),
		provider: rows(registry.getProviderModels(provider)),
		model: registry.find(provider, id)?.name,
	};
}

function firstModelId(registry: ModelRegistry, provider: string): string {
	const id = registry.getAll("all").find(model => model.provider === provider)?.id;
	if (!id) throw new Error(`expected ${provider} rows in the catalog`);
	return id;
}

/** `custom-thinking/unknown-local`'s thinking as `find` and `getAll` report it. */
function thinkingOf(registry: ModelRegistry) {
	const model = registry.find("custom-thinking", "unknown-local");
	const listed = registry.getAll().find(row => row.provider === "custom-thinking" && row.id === "unknown-local");
	return {
		unverified: model?.thinking?.unverified === true,
		efforts: model?.thinking?.efforts,
		listedEfforts: listed?.thinking?.efforts,
	};
}

const learnedMediumEffort = { unverified: false, efforts: [Effort.Medium], listedEfforts: [Effort.Medium] };

/** What a request's probe saves once the host accepts the medium effort for `custom-thinking/unknown-local`. */
function learnMediumEffort(registry: ModelRegistry, dbPath: string): void {
	const model = registry.find("custom-thinking", "unknown-local");
	if (!model) throw new Error("expected custom-thinking/unknown-local");
	const enable = {
		checkedAt: Date.now(),
		format: "openai" as const,
		efforts: [Effort.Medium],
		observed: false,
		attempts: [{ format: "openai" as const, effort: Effort.Medium, accepted: true, observed: false }],
	};
	writeThinkingCapability(model, { enable }, dbPath);
}

/** Clears the Vertex project and location variables; the returned function restores them. */
function clearVertexEnv(): () => void {
	const saved = VERTEX_ENV.map(key => [key, process.env[key]] as const);
	for (const key of VERTEX_ENV) delete process.env[key];
	return () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

function setVertexEnv(): void {
	process.env.GOOGLE_CLOUD_PROJECT = "landing-project";
	process.env.GOOGLE_CLOUD_LOCATION = "us-east5";
}

function vertexOpusOf(registry: ModelRegistry) {
	return {
		found: registry.find("google-vertex", VERTEX_OPUS)?.id,
		listed: registry.getAll().some(row => row.provider === "google-vertex" && row.id === VERTEX_OPUS),
	};
}

/** An extension route for Google: every composition rebuilds Google's rows through it, choosing the card due. */
function routeGoogle(target: ModelRegistry): void {
	target.registerProvider("google", { baseUrl: "https://google-proxy.example/v1beta" }, "ext://price");
}

/** Gemini 4 Argon's input price, which moves from $2 to $4 per million on 2026-12-01. */
function argonInputOf(registry: ModelRegistry) {
	return {
		found: registry.find("google", "gemini-4-argon")?.cost.input,
		listed: registry.getAll().find(row => row.provider === "google" && row.id === "gemini-4-argon")?.cost.input,
	};
}

function factoryOf(registry: ModelRegistry, id: string) {
	return {
		found: registry.find("factory-droid", id)?.id,
		listed: registry.getAll("all").some(row => row.provider === "factory-droid"),
	};
}

function kiroRow(id: string, compactionModel?: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		provider: "kiro",
		api: "kiro-api",
		baseUrl: "https://q.us-east-1.amazonaws.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
		...(compactionModel && { compactionModel }),
	});
}

/** Runs `use` on a connection of its own to the cache database, as another tool would. */
function onCacheDb<T>(cachePath: string, use: (db: Database) => T): T {
	const db = new Database(cachePath);
	try {
		return use(db);
	} finally {
		db.close();
	}
}

/** The content hash stored with `namespace`'s cache row. */
function modelsHash(db: Database, namespace: string): string | undefined {
	return db
		.query<{ models_hash: string }, [string]>("SELECT models_hash FROM model_cache WHERE provider_id = ?")
		.get(namespace)?.models_hash;
}

describe("ModelRegistry startup cache hydration of the payload behind its loaded models", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@model-registry-unchanged-landing-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	});

	afterEach(async () => {
		setSystemTime();
		authStorage.close();
		await tempDir.remove().catch(() => {});
	});

	async function writeModels(providers: Record<string, unknown>, file = "models.yml"): Promise<string> {
		const modelsPath = tempDir.join(file);
		await Bun.write(modelsPath, Bun.YAML.stringify({ providers }));
		return modelsPath;
	}

	/** A host registry and a subagent's mirror of it; `hydrate` is a subagent session's startup cache hydration. */
	function host(modelsPath: string, settings: Settings) {
		const cachePath = tempDir.join("models.db");
		const registry = new ModelRegistry(authStorage, modelsPath, { cacheDbPath: cachePath, settings });
		const child = new ModelRegistry(authStorage, modelsPath, { owner: registry });
		// Every subagent session builds its own hydrator; a mirror's reaches the owner without the launch.
		const hydrate = () => child.createStartupModelCacheHydrator()(new Set(["factory-droid"]));
		return { registry, child, hydrate, cachePath, revision: revisions(registry) };
	}

	/** The account's kiro namespace and the authoritative fingerprint its cached rosters are written under. */
	function kiroAccount() {
		const key = encodeKiroCredential({ kind: "api_key", token: "ksk_landing", region: "us-east-1" });
		authStorage.keys.setRuntime("kiro", key);
		return {
			namespace: resolveModelCacheProviderId("kiro", { apiKey: key }),
			fingerprint: fingerprintStaticModels([], { authoritative: true }),
		};
	}

	test("the first subagent's hydration that reads back the seed rows the host stored keeps the composed catalog", async () => {
		const modelsPath = await writeModels({ loopback });
		const { registry, hydrate, revision } = host(modelsPath, loopbackSettings());
		// The host's background refresh: the keyless fetch lists nothing, so it stores the seed rows it lands.
		await registry.refreshDiscoverableProviders(["factory-droid"], "online");
		await registry.prewarmCatalog();
		expect(revision()).toBe(1);
		const factoryId = firstModelId(registry, "factory-droid");
		const answers = () => ({
			loopback: readers(registry, "loopback", "loopback-model"),
			factory: readers(registry, "factory-droid", factoryId),
		});
		const before = answers();

		await hydrate();
		expect(registry.getProviderDiscoveryState("factory-droid")?.status).toBe("cached");
		expect(revision()).toBe(1);
		expect(answers()).toEqual(before);

		await hydrate();
		expect(revision()).toBe(1);
	});

	test("the same payload stored again by another writer lands as before", async () => {
		const start = Date.now();
		setSystemTime(new Date(start));
		const modelsPath = await writeModels({ loopback });
		const { registry, hydrate, cachePath, revision } = host(modelsPath, loopbackSettings());
		await registry.refreshDiscoverableProviders(["factory-droid"], "online");
		await registry.prewarmCatalog();
		expect(revision()).toBe(1);
		const ids = registry.getProviderModels("factory-droid").map(model => model.id);

		// Another session on the same models.db repeats the keyless refresh a minute later: the payload
		// is byte-identical, but the row now carries that writer's refresh time.
		setSystemTime(new Date(start + 60_000));
		const other = new ModelRegistry(authStorage, modelsPath, {
			cacheDbPath: cachePath,
			settings: loopbackSettings(),
		});
		await other.refreshDiscoverableProviders(["factory-droid"], "online");
		await hydrate();
		expect(revision()).toBe(2);
		expect(registry.getProviderModels("factory-droid").map(model => model.id)).toEqual(ids);

		await hydrate();
		expect(revision()).toBe(2);
	});

	test("a later pass that finds the payload stored records the rows it landed in place of the first pass's", async () => {
		setSystemTime(new Date(Date.now()));
		const modelsPath = await writeModels({ loopback });
		const { registry, hydrate, revision } = host(modelsPath, loopbackSettings());
		await registry.refreshDiscoverableProviders(["factory-droid"], "online");
		await registry.prewarmCatalog();
		expect(revision()).toBe(1);

		// A second refresh in the same instant finds the payload already stored and writes nothing, but
		// lands the rows it read back from the cache in place of the rows the first refresh stored.
		await registry.refreshDiscoverableProviders(["factory-droid"], "online");
		expect(revision()).toBe(2);

		await hydrate();
		expect(revision()).toBe(2);
	});

	test("after a landing of rows whose cache provenance is unknown, the recorded payload stored again lands", async () => {
		setSystemTime(new Date(Date.now()));
		const modelsPath = await writeModels({ loopback });
		const { registry, hydrate, cachePath, revision } = host(modelsPath, loopbackSettings());
		await registry.refreshDiscoverableProviders(["factory-droid"], "online");
		await registry.prewarmCatalog();
		// The payload the host stored is recorded, so its hydration lands nothing.
		await hydrate();
		expect(revision()).toBe(1);
		const namespace = resolveModelCacheProviderId("factory-droid", {});
		const stored = readModelCache(namespace, 24 * 60 * 60 * 1000, Date.now, cachePath);
		if (!stored?.payloadIdentity) throw new Error("expected the stored factory-droid row");

		// Another session stores an empty roster. The hydration reads no cached model and lands the seed rows,
		// for which its manager reports no payload.
		writeModelCache(namespace, Date.now(), [], false, stored.staticFingerprint, cachePath);
		await hydrate();
		expect(revision()).toBe(2);

		// Another session's keyless refresh in the same instant stores the host's payload again.
		const other = new ModelRegistry(authStorage, modelsPath, {
			cacheDbPath: cachePath,
			settings: loopbackSettings(),
		});
		await other.refreshDiscoverableProviders(["factory-droid"], "online");
		const restored = readModelCache(namespace, 24 * 60 * 60 * 1000, Date.now, cachePath);
		expect(restored?.payloadIdentity).toBe(stored.payloadIdentity);
		await hydrate();
		expect(revision()).toBe(3);

		await hydrate();
		expect(revision()).toBe(3);
	});

	describe("a host that starts over the factory-droid row an earlier session stored", () => {
		/**
		 * An earlier session's keyless refresh stored factory-droid's seed rows in models.db. A host starts
		 * `laterMs` afterwards, and its own keyless refresh stores the same rows again.
		 */
		async function hostOverStoredRow(laterMs: number) {
			const start = Date.now();
			setSystemTime(new Date(start));
			const modelsPath = await writeModels({ loopback });
			const earlier = new ModelRegistry(authStorage, modelsPath, {
				cacheDbPath: tempDir.join("models.db"),
				settings: loopbackSettings(),
			});
			await earlier.refreshDiscoverableProviders(["factory-droid"], "online");
			setSystemTime(new Date(start + laterMs));
			const { registry, hydrate, cachePath, revision } = host(modelsPath, loopbackSettings());
			const before = getModelCacheWriteStats();
			await registry.refreshDiscoverableProviders(["factory-droid"], "online");
			const after = getModelCacheWriteStats();
			await registry.prewarmCatalog();
			expect(revision()).toBe(1);
			const writes = {
				written: after.payloadWrites - before.payloadWrites,
				refreshed: after.refreshWrites - before.refreshWrites,
				skipped: after.skippedWrites - before.skippedWrites,
			};
			return { registry, hydrate, cachePath, revision, writes };
		}

		test("a start in the same instant finds the row unchanged, and the hydration keeps the composed catalog", async () => {
			const { hydrate, revision, writes } = await hostOverStoredRow(0);
			expect(writes).toEqual({ written: 0, refreshed: 0, skipped: 1 });

			await hydrate();
			expect(revision()).toBe(1);
		});

		test("a later start stores only a new refresh time, and the hydration keeps the composed catalog", async () => {
			const { hydrate, revision, writes } = await hostOverStoredRow(60_000);
			expect(writes).toEqual({ written: 0, refreshed: 1, skipped: 0 });

			await hydrate();
			expect(revision()).toBe(1);
		});

		test("a different payload stored after the start lands at the hydration and reaches the readers", async () => {
			const { registry, hydrate, cachePath, revision } = await hostOverStoredRow(60_000);
			const namespace = resolveModelCacheProviderId("factory-droid", {});
			const stored = readModelCache(namespace, 24 * 60 * 60 * 1000, Date.now, cachePath);
			if (!stored?.models.length) throw new Error("expected the stored factory-droid row");

			// Another session stores the roster with one model more.
			const added = { ...stored.models[0], id: "landing-added-droid", name: "Landing added droid" };
			writeModelCache(namespace, Date.now(), [...stored.models, added], false, stored.staticFingerprint, cachePath);
			await hydrate();
			expect(revision()).toBe(2);
			const row = `${added.id}: ${added.name}`;
			expect(readers(registry, "factory-droid", added.id)).toMatchObject({
				all: expect.arrayContaining([row]),
				provider: expect.arrayContaining([row]),
				model: added.name,
			});

			await hydrate();
			expect(revision()).toBe(2);
		});
	});

	test("a hydration that finds the cached roster unchanged keeps the composed catalog; a changed row rebuilds it", async () => {
		const { namespace, fingerprint } = kiroAccount();
		const cachePath = tempDir.join("models.db");
		const row = kiroRow("landing-kiro-model");
		writeModelCache(namespace, Date.now(), [{ ...row, name: "Landing Kiro" }], true, fingerprint, cachePath);

		const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"), {
			cacheDbPath: cachePath,
			settings: Settings.isolated({}),
		});
		const revision = revisions(registry);
		const child = new ModelRegistry(authStorage, tempDir.join("models.yml"), { owner: registry });
		const hydrate = () => child.createStartupModelCacheHydrator()(new Set(["kiro"]));
		await registry.prewarmCatalog();
		expect(revision()).toBe(1);
		await hydrate();
		expect(revision()).toBe(2);
		const before = readers(registry, "kiro", row.id);
		expect(before.model).toBe("Landing Kiro");

		await hydrate();
		expect(revision()).toBe(2);
		expect(readers(registry, "kiro", row.id)).toEqual(before);

		writeModelCache(namespace, Date.now(), [{ ...row, name: "Rewritten Kiro" }], true, fingerprint, cachePath);
		await hydrate();
		expect(revision()).toBe(3);
		const rewritten = `${row.id}: Rewritten Kiro`;
		expect(readers(registry, "kiro", row.id)).toEqual({
			order: expect.any(Array),
			all: [rewritten],
			chat: [rewritten],
			available: [rewritten],
			provider: [rewritten],
			model: "Rewritten Kiro",
		});

		await hydrate();
		expect(revision()).toBe(3);
	});

	test("a hydration of a row whose content hash was reset forgets the record, so the restored payload lands once", async () => {
		const { namespace, fingerprint } = kiroAccount();
		const cachePath = tempDir.join("models.db");
		writeModelCache(namespace, Date.now(), [kiroRow("hash-reset-kiro-model")], true, fingerprint, cachePath);
		const registry = new ModelRegistry(authStorage, tempDir.join("models.yml"), {
			cacheDbPath: cachePath,
			settings: Settings.isolated({}),
		});
		const revision = revisions(registry);
		const child = new ModelRegistry(authStorage, tempDir.join("models.yml"), { owner: registry });
		const hydrate = () => child.createStartupModelCacheHydrator()(new Set(["kiro"]));
		// The prewarm lands kiro from its cache row and records that payload, so no hydration of it rebuilds.
		await registry.prewarmCatalog();
		await hydrate();
		expect(revision()).toBe(1);
		await hydrate();
		expect(revision()).toBe(1);
		const hash = onCacheDb(cachePath, db => modelsHash(db, namespace));
		if (!hash) throw new Error("expected the stored kiro row's content hash");

		// Another tool rewrites the payload in place with the same bytes. The cache's trigger clears the content
		// hash, so the read reports no payload identity, while the parse of those bytes returns the rows the
		// registry landed: the hydration lands them again without provenance.
		onCacheDb(cachePath, db => {
			db.run("UPDATE model_cache SET models = models WHERE provider_id = ?", [namespace]);
		});
		expect(onCacheDb(cachePath, db => modelsHash(db, namespace))).toBe("");
		await hydrate();
		expect(revision()).toBe(2);

		// The restored hash brings back the payload, authority and write time the prewarm recorded.
		onCacheDb(cachePath, db => {
			db.run("UPDATE model_cache SET models_hash = ? WHERE provider_id = ?", [hash, namespace]);
		});
		await hydrate();
		expect(revision()).toBe(3);

		await hydrate();
		expect(revision()).toBe(3);
	});

	test("a hydration that lands nothing sends a subscribed mirror the provider's new discovery state without a recompose", async () => {
		const modelsPath = await writeModels({ loopback });
		const { registry, hydrate, revision } = host(modelsPath, loopbackSettings());
		await registry.refreshDiscoverableProviders(["factory-droid"], "online");
		await registry.prewarmCatalog();
		const mirror = new ModelRegistry(authStorage, modelsPath, { owner: registry });
		const batches: ModelRegistryMirrorBatch[] = [];
		const { snapshot } = registry.subscribeMirror(batch => {
			batches.push(batch);
			mirror.applyMirrorBatch(batch);
		});
		mirror.applyMirrorBatch(snapshot);
		const mirrorRevision = revisions(mirror);
		mirror.getAll();
		const observed = () => ({
			owner: revision(),
			mirror: mirrorRevision(),
			state: mirror.getProviderDiscoveryState("factory-droid")?.status,
			batches: batches.map(batch => ({
				catalog: batch.discovery?.catalog !== undefined,
				reorder: batch.discovery?.reorder !== undefined,
				states: batch.discovery?.states !== undefined,
			})),
		});
		expect(observed()).toEqual({ owner: 1, mirror: 1, state: "unavailable", batches: [] });

		await hydrate();
		// Mirror batches flush on a microtask after the pass.
		const turned = Promise.withResolvers<void>();
		setImmediate(turned.resolve);
		await turned.promise;
		expect(observed()).toEqual({
			owner: 1,
			mirror: 1,
			state: "cached",
			batches: [{ catalog: false, reorder: false, states: true }],
		});
	});

	describe("composition inputs a hydration that lands nothing leaves to the next ordinary landing", () => {
		/**
		 * A host with no extension provider, whose subagent hydration just landed nothing for factory-droid.
		 * `refresh` is an ordinary landing: the provider refresh a session runs for a selector it cannot resolve yet.
		 */
		async function heldHost(providers: Record<string, unknown>, register?: (target: ModelRegistry) => void) {
			const modelsPath = await writeModels(providers);
			const settings = userSettings(UNREACHABLE);
			const { registry, hydrate, cachePath, revision } = host(modelsPath, settings);
			register?.(registry);
			await registry.refreshDiscoverableProviders(["factory-droid"], "online");
			await registry.prewarmCatalog();
			const landed = revision();
			await hydrate();
			expect(revision()).toBe(landed);
			const refresh = () => registry.refreshDiscoverableProviders(["factory-droid"], "online-if-uncached");
			return { registry, hydrate, refresh, cachePath, settings, revision, landed };
		}

		test("a learned thinking capability waits through the hydration and lands with the next provider refresh", async () => {
			const { registry, hydrate, refresh, cachePath, revision, landed } = await heldHost({
				"custom-thinking": customThinking,
			});
			const before = thinkingOf(registry);
			expect(before.unverified).toBe(true);
			learnMediumEffort(registry, cachePath);

			await hydrate();
			expect({ revision: revision(), thinking: thinkingOf(registry) }).toEqual({
				revision: landed,
				thinking: before,
			});

			await refresh();
			expect({ revision: revision(), thinking: thinkingOf(registry) }).toEqual({
				revision: landed + 1,
				thinking: learnedMediumEffort,
			});
		});

		test("a Vertex project and location set afterwards wait through the hydration and land with the next provider refresh", async () => {
			const restoreEnv = clearVertexEnv();
			try {
				const { registry, hydrate, refresh, revision, landed } = await heldHost({});
				expect(vertexOpusOf(registry)).toEqual({ found: undefined, listed: false });
				setVertexEnv();

				await hydrate();
				expect({ revision: revision(), opus: vertexOpusOf(registry) }).toEqual({
					revision: landed,
					opus: { found: undefined, listed: false },
				});

				await refresh();
				expect({ revision: revision(), opus: vertexOpusOf(registry) }).toEqual({
					revision: landed + 1,
					opus: { found: VERTEX_OPUS, listed: true },
				});
			} finally {
				restoreEnv();
			}
		});

		test("a dated price card that falls due afterwards waits through the hydration and lands with the next provider refresh", async () => {
			setSystemTime(new Date("2026-11-30T00:00:00Z"));
			const { registry, hydrate, refresh, revision, landed } = await heldHost({}, routeGoogle);
			expect(argonInputOf(registry)).toEqual({ found: 2, listed: 2 });
			setSystemTime(new Date("2026-12-02T00:00:00Z"));

			await hydrate();
			expect({ revision: revision(), argon: argonInputOf(registry) }).toEqual({
				revision: landed,
				argon: { found: 2, listed: 2 },
			});

			await refresh();
			expect({ revision: revision(), argon: argonInputOf(registry) }).toEqual({
				revision: landed + 1,
				argon: { found: 4, listed: 4 },
			});
		});

		test("an alias another registry teaches for a held provider's own rows waits through the hydration and lands with the next reapply", async () => {
			// Learned aliases are process-wide and outlive the test, so the model ids are this test's own.
			const foo = `alias${crypto.randomUUID().slice(0, 8)}-foo`;
			const bar = `${foo}-bar`;
			const { namespace, fingerprint } = kiroAccount();
			const cachePath = tempDir.join("models.db");
			const roster = [kiroRow(foo), kiroRow(bar, `${foo}-thinking`)];
			writeModelCache(namespace, Date.now(), roster, true, fingerprint, cachePath);
			const { registry, child, revision } = host(tempDir.join("models.yml"), userSettings(UNREACHABLE));
			const hydrate = () => child.createStartupModelCacheHydrator()(new Set(["kiro"]));
			const compactionModel = () => ({
				found: registry.find("kiro", bar)?.compactionModel,
				listed: registry.getAll().find(row => row.provider === "kiro" && row.id === bar)?.compactionModel,
			});
			await registry.prewarmCatalog();
			await hydrate();
			expect(compactionModel()).toEqual({ found: `${foo}-thinking`, listed: `${foo}-thinking` });
			const landed = revision();

			// Another registry hydrates the same account's roster with foo's thinking twin; the manager
			// collapses the pair into foo, which teaches the process that `foo-thinking` means foo.
			const otherCache = tempDir.join("other-models.db");
			const twins = [kiroRow(foo), kiroRow(`${foo}-thinking`)];
			writeModelCache(namespace, Date.now(), twins, true, fingerprint, otherCache);
			const other = new ModelRegistry(authStorage, tempDir.join("other-models.yml"), {
				cacheDbPath: otherCache,
				settings: userSettings(UNREACHABLE),
			});
			await other.createStartupModelCacheHydrator()(new Set(["kiro"]));
			expect(
				other
					.getAll()
					.filter(row => row.provider === "kiro")
					.map(row => row.id),
			).toEqual([foo]);

			await hydrate();
			expect({ compaction: compactionModel(), revision: revision() }).toEqual({
				compaction: { found: `${foo}-thinking`, listed: `${foo}-thinking` },
				revision: landed,
			});

			// The session's settings listener reapplies model policies, which composes the catalog again.
			await registry.reapplyModelPolicies();
			expect({ compaction: compactionModel(), revision: revision() }).toEqual({
				compaction: { found: foo, listed: foo },
				revision: landed + 1,
			});
		});

		test("a provider disabled afterwards keeps its rows through a hydration and leaves the catalog at the next reapply", async () => {
			const { registry, hydrate, settings, revision, landed } = await heldHost({});
			const factoryId = firstModelId(registry, "factory-droid");
			cfgDisabledProviders.set(settings, [...UNREACHABLE, "factory-droid"]);
			expect(cfgDisabledProviders.get(settings).includes("factory-droid")).toBe(true);

			// A disabled provider is not hydrated, and `find` refuses it at once.
			await hydrate();
			expect({ ...factoryOf(registry, factoryId), revision: revision() }).toEqual({
				found: undefined,
				listed: true,
				revision: landed,
			});

			// The session's settings listener reapplies model policies.
			await registry.reapplyModelPolicies();
			expect({ ...factoryOf(registry, factoryId), revision: revision() }).toEqual({
				found: undefined,
				listed: false,
				revision: landed + 1,
			});

			// Enabled again, it is hydrated again: the reapply's reset dropped its payload record.
			cfgDisabledProviders.set(settings, [...UNREACHABLE]);
			await hydrate();
			expect({ ...factoryOf(registry, factoryId), revision: revision() }).toEqual({
				found: factoryId,
				listed: true,
				revision: landed + 2,
			});
		});
	});

	describe("live composition inputs after a hydration that landed nothing", () => {
		/**
		 * A host whose subagent hydration just landed nothing. A session start re-lands the extension
		 * gateway's cached rows offline, then hydrates factory-droid's cache.
		 */
		async function hostAfterNoOpLanding(
			providers: Record<string, unknown>,
			register?: (target: ModelRegistry) => void,
		) {
			const modelsPath = await writeModels(providers);
			const cachePath = tempDir.join("models.db");
			const settings = userSettings(UNREACHABLE);
			// Another session's online refresh stored the gateway's catalog.
			const writer = new ModelRegistry(authStorage, modelsPath, { cacheDbPath: cachePath, settings });
			writer.registerProvider(gateway, gatewayConfig(["landing-alpha"]), "ext://landing");
			await writer.refreshRuntimeProviders("online");

			const { registry, child, hydrate, revision } = host(modelsPath, settings);
			registry.registerProvider(gateway, gatewayConfig(["landing-alpha"]), "ext://landing");
			register?.(registry);
			const sessionStart = async () => {
				await child.refreshRuntimeProviders("offline");
				await hydrate();
			};
			await registry.refreshDiscoverableProviders(["factory-droid"], "online");
			await registry.prewarmCatalog();
			await sessionStart();
			const landed = revision();
			await hydrate();
			expect(revision()).toBe(landed);
			return { registry, sessionStart, cachePath, settings, revision, landed };
		}

		test("a thinking capability learned afterwards reaches the catalog at the next session start", async () => {
			const { registry, sessionStart, cachePath, revision, landed } = await hostAfterNoOpLanding({
				"custom-thinking": customThinking,
			});
			const before = thinkingOf(registry);
			expect(before.unverified).toBe(true);
			learnMediumEffort(registry, cachePath);
			expect(thinkingOf(registry)).toEqual(before);

			await sessionStart();
			expect(revision()).toBe(landed + 1);
			expect(thinkingOf(registry)).toEqual(learnedMediumEffort);
		});

		test("a Vertex project and location set afterwards reach the catalog at the next session start", async () => {
			const restoreEnv = clearVertexEnv();
			try {
				const { registry, sessionStart, revision, landed } = await hostAfterNoOpLanding({});
				expect(vertexOpusOf(registry)).toEqual({ found: undefined, listed: false });
				setVertexEnv();
				expect(vertexOpusOf(registry)).toEqual({ found: undefined, listed: false });

				await sessionStart();
				expect(revision()).toBe(landed + 1);
				expect(vertexOpusOf(registry)).toEqual({ found: VERTEX_OPUS, listed: true });
			} finally {
				restoreEnv();
			}
		});

		test("a dated price card that falls due afterwards reaches the catalog at the next session start", async () => {
			setSystemTime(new Date("2026-11-30T00:00:00Z"));
			const { registry, sessionStart, revision, landed } = await hostAfterNoOpLanding({}, routeGoogle);
			expect(argonInputOf(registry)).toEqual({ found: 2, listed: 2 });
			setSystemTime(new Date("2026-12-02T00:00:00Z"));
			expect(argonInputOf(registry)).toEqual({ found: 2, listed: 2 });

			await sessionStart();
			expect(revision()).toBe(landed + 1);
			expect(argonInputOf(registry)).toEqual({ found: 4, listed: 4 });
		});

		test("a variant alias another registry learns afterwards reaches the catalog at the next session start", async () => {
			// Learned aliases are process-wide and outlive the test, so the provider name is this test's own.
			const provider = `alias-host-${crypto.randomUUID().slice(0, 8)}`;
			const endpoint = { baseUrl: "https://alias.example/v1", apiKey: "ALIAS_KEY", api: "openai-completions" };
			const { registry, sessionStart, revision, landed } = await hostAfterNoOpLanding({
				[provider]: { ...endpoint, models: [{ id: "foo" }, { id: "bar", compactionModel: "foo-thinking" }] },
			});
			const compactionModel = () => ({
				found: registry.find(provider, "bar")?.compactionModel,
				listed: registry.getAll().find(row => row.provider === provider && row.id === "bar")?.compactionModel,
			});
			expect(compactionModel()).toEqual({ found: "foo-thinking", listed: "foo-thinking" });
			// Another registry lists the same host with foo's thinking twin; the pair collapses into foo,
			// which teaches the process that `foo-thinking` now means `foo`.
			const otherModels = await writeModels(
				{ [provider]: { ...endpoint, models: [{ id: "foo" }, { id: "foo-thinking" }] } },
				"other-models.yml",
			);
			const other = new ModelRegistry(authStorage, otherModels, {
				cacheDbPath: tempDir.join("other-models.db"),
				settings: userSettings(UNREACHABLE),
			});
			expect(
				other
					.getAll()
					.filter(row => row.provider === provider)
					.map(row => row.id),
			).toEqual(["foo"]);
			expect(compactionModel()).toEqual({ found: "foo-thinking", listed: "foo-thinking" });

			await sessionStart();
			expect(revision()).toBe(landed + 1);
			expect(compactionModel()).toEqual({ found: "foo", listed: "foo" });
		});

		test("a provider disabled afterwards leaves the catalog when policies are reapplied, and returns once enabled", async () => {
			const { registry, settings, revision, landed } = await hostAfterNoOpLanding({});
			const factoryId = firstModelId(registry, "factory-droid");
			// The session's disabledProviders listener reapplies model policies after each change.
			cfgDisabledProviders.set(settings, [...UNREACHABLE, "factory-droid"]);
			expect(cfgDisabledProviders.get(settings).includes("factory-droid")).toBe(true);
			expect(factoryOf(registry, factoryId)).toEqual({ found: undefined, listed: true });
			await registry.reapplyModelPolicies();
			expect(factoryOf(registry, factoryId)).toEqual({ found: undefined, listed: false });
			expect(revision()).toBe(landed + 1);

			cfgDisabledProviders.set(settings, [...UNREACHABLE]);
			await registry.reapplyModelPolicies();
			expect(factoryOf(registry, factoryId)).toEqual({ found: factoryId, listed: true });
			expect(revision()).toBe(landed + 2);
		});
	});
});
