import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	type CacheEntry,
	claimModelCacheWrite,
	getModelCacheWriteStats,
	type ModelCacheWriteGuard,
	type ModelCacheWriteOutcome,
	readModelCache,
	retainModelCacheConnection,
	writeModelCache,
	writeModelCacheAsync,
} from "@oh-my-pi/pi-catalog/model-cache";
import {
	fingerprintStaticModels,
	type ModelManagerOptions,
	resolveProviderModels,
} from "@oh-my-pi/pi-catalog/model-manager";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const BASE_URL = "https://scoped-reuse.example.test/v1";
const TTL_MS = 3_600_000;
/** This resolver's namespace, the exact old namespace it replaces, and two namespaces next to that one. */
const OWN = "custom:scoped-reuse:current";
const LEGACY = "custom:scoped-reuse:old";
const ADJACENT = [`${LEGACY}-2`, LEGACY.slice(0, -1)];
/** Another credential's namespace, under the prefix a fallback searches. */
const FALLBACK_PREFIX = "custom:scoped-reuse:key-";
const OTHER_KEY = `${FALLBACK_PREFIX}a`;
const OLDER_POLICY = "an-older-build";
const WRITERS = ["writeModelCache", "writeModelCacheAsync"] as const;
type Writer = (typeof WRITERS)[number];

function spec(id: string): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "custom",
		baseUrl: BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	};
}

const bundled = spec("bundled-model");
const listed = spec("listed-model");
const model = (id: string) => buildModel(spec(id));
const ids = (models: readonly { id: string }[] | undefined) => (models ?? []).map(entry => entry.id).sort();
const read = (dbPath: string, namespace: string) =>
	readModelCache<"openai-completions">(namespace, TTL_MS, Date.now, dbPath);

async function withTempDir<T>(body: (dbPath: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-scoped-reuse-"));
	try {
		return await body(path.join(dir, "models.db"));
	} finally {
		await removeWithRetries(dir);
	}
}

/** Runs `use` on a separate connection, as another process would. */
function withDb<T>(dbPath: string, use: (db: Database) => T): T {
	const db = new Database(dbPath);
	try {
		return use(db);
	} finally {
		db.close();
	}
}

/** Every payload and freshness row, one line each, sorted: equal before and after means nothing changed. */
function storedRows(dbPath: string): string[] {
	return withDb(dbPath, db =>
		[
			...db
				.query<{ row: string }, []>(
					`SELECT 'payload ' || provider_id || ' ' || materialization_policy || ' ' || updated_at || ' '
						|| authoritative || ' ' || models_hash AS row FROM model_cache`,
				)
				.all(),
			...db
				.query<{ row: string }, []>(
					`SELECT 'freshness ' || provider_id || ' ' || materialization_policy || ' ' || payload_updated_at
						|| ' ' || updated_at || ' ' || authoritative AS row FROM model_cache_freshness`,
				)
				.all(),
		]
			.map(({ row }) => row)
			.sort(),
	);
}

/** How many payload rows (of any policy) and freshness rows `namespace` has. */
function rowCounts(dbPath: string, namespace: string): { payload: number; freshness: number } {
	return withDb(dbPath, db => ({
		payload:
			db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM model_cache WHERE provider_id = ?").get(namespace)
				?.n ?? 0,
		freshness:
			db
				.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM model_cache_freshness WHERE provider_id = ?")
				.get(namespace)?.n ?? 0,
	}));
}

/**
 * Stores the old namespace as an upgrade finds it: a payload row of this build and one of an older build, each
 * with a freshness row. Each adjacent namespace gets a payload row and a freshness row.
 */
function seedLegacy(dbPath: string): void {
	for (const id of [LEGACY, ...ADJACENT]) {
		writeModelCache(id, 1_000, [model("legacy-model")], true, "fp", dbPath);
		// The same payload stored again later records its freshness in the side row.
		writeModelCache(id, 2_000, [model("legacy-model")], false, "fp", dbPath);
	}
	withDb(dbPath, db => {
		db.run(
			`INSERT INTO model_cache (provider_id, version, materialization_policy, updated_at, authoritative,
				static_fingerprint, header_omitted_model_ids, unrestorable_header_model_ids, header_restore_version,
				models_hash, models)
			SELECT provider_id, version, ?, updated_at, authoritative, static_fingerprint, header_omitted_model_ids,
				unrestorable_header_model_ids, header_restore_version, models_hash, models
			FROM model_cache WHERE provider_id = ?`,
			[OLDER_POLICY, LEGACY],
		);
		db.run(
			`INSERT INTO model_cache_freshness (provider_id, materialization_policy, payload_updated_at, updated_at,
				authoritative) VALUES (?, ?, 1000, 3000, 0)`,
			[LEGACY, OLDER_POLICY],
		);
	});
}

/** The old namespace has no row left, and each adjacent namespace keeps its rows. */
function expectRetired(dbPath: string): void {
	expect(rowCounts(dbPath, LEGACY)).toEqual({ payload: 0, freshness: 0 });
	for (const id of ADJACENT) expect(rowCounts(dbPath, id)).toEqual({ payload: 1, freshness: 1 });
}

/** The old namespace keeps every row `seedLegacy` stored, and so does each adjacent namespace. */
function expectKept(dbPath: string): void {
	expect(rowCounts(dbPath, LEGACY)).toEqual({ payload: 2, freshness: 2 });
	for (const id of ADJACENT) expect(rowCounts(dbPath, id)).toEqual({ payload: 1, freshness: 1 });
}

/** Stores `modelIds` under this resolver's namespace through `writer`. */
function writeOwn(
	writer: Writer,
	dbPath: string,
	updatedAt: number,
	modelIds: readonly string[],
	guard?: ModelCacheWriteGuard,
): Promise<ModelCacheWriteOutcome> {
	const models = modelIds.map(id => model(id));
	return writer === "writeModelCache"
		? Promise.resolve(writeModelCache(OWN, updatedAt, models, true, "fp", dbPath, [], undefined, guard))
		: writeModelCacheAsync(OWN, updatedAt, models, true, "fp", dbPath, [], undefined, undefined, undefined, guard);
}

/** Stores `modelIds` under this resolver's namespace with `claim`, the claim of a write called earlier. */
function writeClaimed(
	dbPath: string,
	claim: number,
	updatedAt: number,
	modelIds: readonly string[],
	guard?: ModelCacheWriteGuard,
): Promise<ModelCacheWriteOutcome> {
	const models = modelIds.map(id => model(id));
	return writeModelCacheAsync(OWN, updatedAt, models, true, "fp", dbPath, [], undefined, undefined, claim, guard);
}

/** Writes that landed in this process so far: stored, refreshed, or found unchanged. */
function landedWrites(): number {
	const stats = getModelCacheWriteStats();
	return stats.payloadWrites + stats.refreshWrites + stats.skippedWrites;
}

async function turns(count: number): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Waits, one event-loop turn at a time, until `count` rows wait for the shared cache writer. */
async function untilQueued(count: number): Promise<void> {
	for (let turn = 0; getModelCacheWriteStats().queuedWrites < count; turn++) {
		if (turn === 100_000) throw new Error(`fewer than ${count} cache writes ever queued`);
		await turns(1);
	}
}

/**
 * Runs `body` and returns the cache statements any connection of this process ran meanwhile. Each cache read or
 * write on an unpinned path opens its own connection and first creates the cache tables with `run`, so any cache
 * access during `body` shows up here.
 */
async function cacheStatementsDuring<T>(body: () => Promise<T>): Promise<{ result: T; statements: string[] }> {
	const statements: string[] = [];
	const realRun = Database.prototype.run;
	const runSpy = spyOn(Database.prototype, "run").mockImplementation(function (
		this: Database,
		...args: Parameters<typeof realRun>
	) {
		if (args[0].includes("model_cache")) statements.push(args[0]);
		return realRun.apply(this, args);
	});
	try {
		return { result: await body(), statements };
	} finally {
		runSpy.mockRestore();
	}
}

/** An offline batch that records each namespace a resolver looks up in it. */
class WatchedSnapshots extends Map<string, CacheEntry<"openai-completions">> {
	readonly asked: string[] = [];

	override get(key: string): CacheEntry<"openai-completions"> | undefined {
		this.asked.push(key);
		return super.get(key);
	}
}

/** An authoritative endpoint under this resolver's namespace that lists `listed` over a bundled `bundled`. */
function options(
	dbPath: string,
	overrides: Partial<ModelManagerOptions<"openai-completions">> = {},
): ModelManagerOptions<"openai-completions"> {
	return {
		providerId: "custom",
		cacheDbPath: dbPath,
		cacheProviderId: OWN,
		staticModels: [bundled],
		dynamicModelsAuthoritative: true,
		fetchDynamicModels: async () => [listed],
		...overrides,
	};
}

const failingFetch = async () => {
	throw new Error("listing failed");
};

/** A refresh that writes without a successful endpoint listing. */
interface FailedRefresh {
	/** Options of a successful listing stored first, kept for the refresh; absent: another key's list is stored. */
	base?: Partial<ModelManagerOptions<"openai-completions">>;
	refresh: Partial<ModelManagerOptions<"openai-completions">>;
	retainedRoster?: true;
	writeOutcome?: ModelCacheWriteOutcome;
}

const modelsDev = { fetch: async () => [], map: () => [] };
const failedRefreshes: [string, FailedRefresh][] = [
	[
		"a failed refresh that re-stores its list",
		{ base: { dynamicModelsAuthoritative: false }, refresh: { fetchDynamicModels: failingFetch } },
	],
	[
		"a failed refresh that keeps its retained roster",
		{ base: {}, refresh: { fetchDynamicModels: failingFetch }, retainedRoster: true },
	],
	[
		"a failed refresh with another key's list standing in",
		{
			refresh: { fetchDynamicModels: failingFetch, cacheFallback: { prefix: FALLBACK_PREFIX, baseUrl: BASE_URL } },
		},
	],
	[
		"a models.dev answer while the endpoint fails",
		{
			base: { modelsDev },
			// A catalog upgrade makes the retained roster's payload row a new write.
			refresh: { fetchDynamicModels: failingFetch, staticModels: [{ ...bundled, contextWindow: 300_000 }] },
			retainedRoster: true,
			writeOutcome: "written",
		},
	],
];

describe("reuse none", () => {
	// A listing whose stored rows nothing proves current reads no stored row, takes no freshness or authority
	// from storage, and writes nothing. Input: a fresh stored list for this namespace with a model the endpoint
	// may no longer serve, another key's stored list, an offline batch, an old namespace to replace, a refresh
	// that fails, and a bundled model the stored list's authority would remove. Expected: the bundled model
	// alone, stale, with no cache statement run and every row as it was. The default reuse, as control, serves
	// the stored models and removes the bundled one. If this regresses, a user sees and picks models that an
	// earlier key listed, and loses a bundled model, until the endpoint answers again.
	test("ignores a fresh stored list, another key's list and an offline batch, and writes nothing", async () => {
		await withTempDir(async dbPath => {
			const fingerprint = fingerprintStaticModels([buildModel(bundled)], { authoritative: true });
			const stored = [model("listed-model"), model("poison-model")];
			writeModelCache(OWN, Date.now(), stored, true, fingerprint, dbPath);
			writeModelCache(OTHER_KEY, Date.now(), [model("other-key-model")], true, "fp", dbPath);
			seedLegacy(dbPath);
			const snapshots = new WatchedSnapshots();
			const warm = read(dbPath, OWN);
			expect(ids(warm?.models)).toEqual(["listed-model", "poison-model"]);
			if (warm) snapshots.set(OWN, warm);
			let fetches = 0;
			const none = options(dbPath, {
				reuse: "none",
				supersedes: [LEGACY],
				cacheFallback: { prefix: FALLBACK_PREFIX, baseUrl: BASE_URL },
				fetchDynamicModels: () => {
					fetches++;
					return failingFetch();
				},
			});
			const before = storedRows(dbPath);
			const landedBefore = landedWrites();

			const { result, statements } = await cacheStatementsDuring(async () => [
				await resolveProviderModels(none, "online-if-uncached"),
				await resolveProviderModels(none, "online"),
				await resolveProviderModels(none, "offline", snapshots),
			]);
			for (const resolved of result) {
				expect(ids(resolved.models)).toEqual(["bundled-model"]);
				expect(resolved).toMatchObject({ stale: true, source: "bundled" });
				expect(resolved.retainedRoster).toBeUndefined();
				expect(resolved.writeOutcome).toBeUndefined();
			}
			expect(fetches).toBe(2);
			expect(statements).toEqual([]);
			expect(snapshots.asked).toEqual([]);
			expect(storedRows(dbPath)).toEqual(before);
			expect(landedWrites()).toBe(landedBefore);

			// Control: the default reuse serves the fresh list without a request, also from the offline batch,
			// and after a failed refresh the stored list's authority removes the bundled model.
			const scoped = { ...none, reuse: "scoped" as const };
			const control = await cacheStatementsDuring(async () => [
				await resolveProviderModels(scoped, "online-if-uncached"),
				await resolveProviderModels(scoped, "offline", snapshots),
				await resolveProviderModels(scoped, "online"),
			]);
			const [fresh, offline, failed] = control.result;
			expect(ids(fresh?.models)).toEqual(["listed-model", "poison-model"]);
			expect(fresh?.stale).toBe(false);
			expect(ids(offline?.models)).toEqual(["listed-model", "poison-model"]);
			expect(snapshots.asked).toEqual([OWN]);
			expect(ids(failed?.models)).toEqual(["listed-model", "poison-model"]);
			expect(failed).toMatchObject({ stale: true, retainedRoster: true });
			expect(fetches).toBe(3);
			expect(control.statements.length).toBeGreaterThan(0);
			// A retained list is no new answer, so the old namespace stays.
			expectKept(dbPath);
		});
	});

	// A successful listing under reuse none resolves as it does today, including the removal of models the
	// endpoint did not list, and still stores nothing. Input: a fresh stored list with a stale model, an old
	// namespace to replace, and an endpoint that lists one model. Expected: the listed model alone, not stale,
	// no write outcome, no cache statement, every row as it was. The default reuse, as control, stores the list
	// and retires the old namespace. If this regresses, a listing that must not be kept is stored and offered
	// again after a restart, or replaces another list's rows.
	test("resolves a successful listing as usual and stores nothing", async () => {
		await withTempDir(async dbPath => {
			writeModelCache(OWN, Date.now(), [model("listed-model"), model("poison-model")], true, "fp", dbPath);
			seedLegacy(dbPath);
			const before = storedRows(dbPath);

			const { result, statements } = await cacheStatementsDuring(() =>
				resolveProviderModels(
					options(dbPath, { reuse: "none", supersedes: [LEGACY], proof: () => true }),
					"online-if-uncached",
				),
			);
			expect(ids(result.models)).toEqual(["listed-model"]);
			expect(result).toMatchObject({ stale: false, source: "provider" });
			expect(result.writeOutcome).toBeUndefined();
			expect(statements).toEqual([]);
			expect(storedRows(dbPath)).toEqual(before);

			const scoped = await resolveProviderModels(options(dbPath, { supersedes: [LEGACY] }), "online");
			expect(scoped.writeOutcome).toBe("written");
			expect(ids(read(dbPath, OWN)?.models)).toEqual(["listed-model"]);
			expectRetired(dbPath);
		});
	});
});

describe("another credential's stored list", () => {
	// Another key's stored list can stand in while this key has none, but only as a stale list with no
	// authority, including the authority of its stored payload. Input: an authoritative list stored under
	// another key, nothing under this key, and a refresh that fails. Expected: the other list merged over the
	// bundled models, stale, not a retained roster, so the bundled model stays; the copy stored for this key
	// has no authority. Control: the same list stored under this key's own namespace is its retained roster
	// and removes the bundled model. If this regresses, another key's models replace this key's roster and
	// remove bundled models this key can use.
	test("stands in stale and without authority, so it never removes a bundled model", async () => {
		await withTempDir(async dbPath => {
			writeModelCache(OTHER_KEY, Date.now(), [model("listed-model")], true, "fp", dbPath);
			const result = await resolveProviderModels(
				options(dbPath, {
					cacheFallback: { prefix: FALLBACK_PREFIX, baseUrl: BASE_URL },
					fetchDynamicModels: failingFetch,
				}),
				"online",
			);
			expect(result.retainedRoster).toBeUndefined();
			expect(result).toMatchObject({ stale: true, source: "cache" });
			expect(ids(result.models)).toEqual(["bundled-model", "listed-model"]);
			expect(read(dbPath, OWN)).toMatchObject({ authoritative: false, payloadAuthoritative: false });
			expect(ids(read(dbPath, OWN)?.models)).toEqual(["bundled-model", "listed-model"]);

			const ownList = "custom:scoped-reuse:own-list";
			writeModelCache(ownList, Date.now(), [model("listed-model")], true, "fp", dbPath);
			const control = await resolveProviderModels(
				options(dbPath, { cacheProviderId: ownList, fetchDynamicModels: failingFetch }),
				"online",
			);
			expect(control.retainedRoster).toBe(true);
			expect(ids(control.models)).toEqual(["listed-model"]);
		});
	});
});

describe("retiring superseded namespaces", () => {
	// A write that lands deletes the exact namespaces it supersedes, every payload and freshness row of them, in
	// its own transaction, and a later read in this process no longer sees them. Input: an old namespace with
	// rows of two builds and freshness rows, two namespaces next to it, a read that remembers the old one, and a
	// write that stores a new list, refreshes an equal one, or finds an equal one already stored; the list of
	// superseded names repeats the old one and names the write's own namespace. Expected: that outcome, the old
	// namespace gone from the database and from the read, the adjacent namespaces and the new list kept. If this
	// regresses, an upgrade keeps offering the old list, or deletes a list that another reader still uses.
	test.each(
		WRITERS.flatMap(writer => (["written", "refreshed", "skipped"] as const).map(kind => [writer, kind] as const)),
	)("%s retires the superseded namespace on a %s write", async (writer, kind) => {
		await withTempDir(async dbPath => {
			seedLegacy(dbPath);
			if (kind === "refreshed") writeModelCache(OWN, 1_000, [model("listed-model")], true, "fp", dbPath);
			if (kind === "skipped") writeModelCache(OWN, 5_000, [model("listed-model")], true, "fp", dbPath);
			using _pin = retainModelCacheConnection(dbPath);
			expect(ids(read(dbPath, LEGACY)?.models)).toEqual(["legacy-model"]);

			const outcome = await writeOwn(writer, dbPath, 5_000, ["listed-model"], { supersedes: [LEGACY, OWN, LEGACY] });
			expect(outcome).toBe(kind);
			expectRetired(dbPath);
			expect(read(dbPath, LEGACY)).toBeNull();
			expect(ids(read(dbPath, OWN)?.models)).toEqual(["listed-model"]);
		});
	});

	// Retirement belongs to the write's transaction: when the transaction fails, neither the new list nor the
	// retirement is kept. Input: an old namespace to replace and a database that refuses the transaction's last
	// statement. Expected: outcome failed and every row as it was. If this regresses, a failed upgrade write
	// deletes the old list without storing the new one, and the next start has no stored models at all.
	test.each(WRITERS)("%s that fails part-way keeps every row", async writer => {
		await withTempDir(async dbPath => {
			seedLegacy(dbPath);
			const before = storedRows(dbPath);
			withDb(dbPath, db =>
				db.run(`CREATE TRIGGER refuse_retirement BEFORE DELETE ON model_cache_freshness
					WHEN OLD.provider_id = '${LEGACY}' BEGIN SELECT RAISE(ABORT, 'refused'); END`),
			);

			expect(await writeOwn(writer, dbPath, 5_000, ["listed-model"], { supersedes: [LEGACY] })).toBe("failed");
			withDb(dbPath, db => db.run("DROP TRIGGER refuse_retirement"));
			expect(storedRows(dbPath)).toEqual(before);
		});
	});

	// A write that loses to a write called after it retires nothing, whether it loses before it queues or in the
	// queue. Input: an old namespace to replace; a newer write that lands first, or that queues first behind
	// another connection's write lock. Expected: the older write is superseded, the newer list is stored, and
	// the old namespace keeps every row. If this regresses, a stale answer deletes rows the current answer does
	// not replace.
	test("a superseded write retires nothing", async () => {
		await withTempDir(async dbPath => {
			seedLegacy(dbPath);
			const first = claimModelCacheWrite();
			expect(writeModelCache(OWN, 6_000, [model("newer-model")], true, "fp", dbPath)).toBe("written");
			const before = storedRows(dbPath);
			expect(await writeClaimed(dbPath, first, 5_000, ["listed-model"], { supersedes: [LEGACY] })).toBe(
				"superseded",
			);
			expect(storedRows(dbPath)).toEqual(before);

			const second = claimModelCacheWrite();
			const blocker = new Database(dbPath);
			try {
				blocker.run("BEGIN IMMEDIATE");
				const queued = getModelCacheWriteStats().queuedWrites;
				const newer = writeModelCacheAsync(OWN, 7_000, [model("newest-model")], true, "fp", dbPath);
				await untilQueued(queued + 1);
				const older = writeClaimed(dbPath, second, 5_000, ["listed-model"], { supersedes: [LEGACY] });
				await untilQueued(queued + 2);
				blocker.run("COMMIT");
				expect(await newer).toBe("written");
				expect(await older).toBe("superseded");
			} finally {
				if (blocker.inTransaction) blocker.run("ROLLBACK");
				blocker.close();
			}
			expectKept(dbPath);
			expect(ids(read(dbPath, OWN)?.models)).toEqual(["newest-model"]);
		});
	});

	// A write aborted while it waits for the write lock retires nothing. Input: an old namespace to replace, a
	// write queued behind another connection's write lock, and its abort. Expected: outcome aborted, and after
	// the lock is released and another row lands, the old namespace keeps every row and nothing is stored for
	// this namespace. If this regresses, a cancelled refresh deletes the old list without storing a new one.
	test("an aborted write retires nothing", async () => {
		await withTempDir(async dbPath => {
			seedLegacy(dbPath);
			const blocker = new Database(dbPath);
			try {
				blocker.run("BEGIN IMMEDIATE");
				const queued = getModelCacheWriteStats().queuedWrites;
				const controller = new AbortController();
				const pending = writeModelCacheAsync(
					OWN,
					5_000,
					[model("listed-model")],
					true,
					"fp",
					dbPath,
					[],
					undefined,
					controller.signal,
					undefined,
					{ supersedes: [LEGACY] },
				);
				await untilQueued(queued + 1);
				controller.abort();
				expect(await pending).toBe("aborted");
				blocker.run("COMMIT");
			} finally {
				if (blocker.inTransaction) blocker.run("ROLLBACK");
				blocker.close();
			}
			// The writer lands rows oldest first, so this one lands after the writer has passed the aborted one.
			expect(await writeModelCacheAsync("custom:scoped-reuse:flush", 1_000, [], true, "fp", dbPath)).toBe("written");
			expectKept(dbPath);
			expect(rowCounts(dbPath, OWN)).toEqual({ payload: 0, freshness: 0 });
		});
	});
});

describe("the write proof", () => {
	// A proof that is already false rejects the write before anything is compared or claimed, also where the
	// stored row is unchanged and the write would otherwise be skipped. Input: a stored list, an old namespace,
	// and two writes with a false proof, one unchanged and one new with a superseded name. Expected: both are
	// rejected, every row is as it was, and a write called before them still lands, so no claim was recorded.
	// Control: with a true proof the unchanged write is skipped and the new one is written and retires. If this
	// regresses, a list stored for a key the user has since removed replaces the current list or blocks it.
	test.each(WRITERS)("%s rejects a write whose proof is already false", async writer => {
		await withTempDir(async dbPath => {
			writeModelCache(OWN, 5_000, [model("listed-model")], true, "fp", dbPath);
			seedLegacy(dbPath);
			const before = storedRows(dbPath);
			const earlier = claimModelCacheWrite();
			let checks = 0;
			const stale = () => {
				checks++;
				return false;
			};

			expect(await writeOwn(writer, dbPath, 5_000, ["listed-model"], { proof: stale })).toBe("rejected");
			expect(await writeOwn(writer, dbPath, 5_000, ["new-model"], { supersedes: [LEGACY], proof: stale })).toBe(
				"rejected",
			);
			expect(checks).toBe(2);
			expect(storedRows(dbPath)).toEqual(before);
			expect(await writeClaimed(dbPath, earlier, 4_000, ["earlier-model"])).toBe("written");

			const current = () => true;
			expect(await writeOwn(writer, dbPath, 4_000, ["earlier-model"], { proof: current })).toBe("skipped");
			expect(await writeOwn(writer, dbPath, 5_000, ["new-model"], { supersedes: [LEGACY], proof: current })).toBe(
				"written",
			);
			expectRetired(dbPath);
		});
	});

	// The proof is checked again inside the write transaction, just before any row changes. Input: an old
	// namespace to replace and a proof that is true at the first check and false at the second. Expected: the
	// write is rejected after exactly two checks, every row is as it was, and a write called before it still
	// lands. If this regresses, an answer that went stale while its rows were prepared is stored anyway.
	test.each(WRITERS)("%s checks the proof again inside its transaction", async writer => {
		await withTempDir(async dbPath => {
			seedLegacy(dbPath);
			const before = storedRows(dbPath);
			const earlier = claimModelCacheWrite();
			let checks = 0;

			const outcome = await writeOwn(writer, dbPath, 5_000, ["listed-model"], {
				supersedes: [LEGACY],
				proof: () => ++checks === 1,
			});
			expect(outcome).toBe("rejected");
			expect(checks).toBe(2);
			expect(storedRows(dbPath)).toEqual(before);
			expect(await writeClaimed(dbPath, earlier, 4_000, ["earlier-model"])).toBe("written");
		});
	});

	// A queued write waits while another connection holds the write lock; its proof decides what happens when
	// the lock is released. Input: an old namespace to replace, a write refused by the held lock, and a proof
	// that turns false, or stays true, while the write waits. Expected: a false proof rejects the write with
	// every row as it was and no claim recorded; a true proof writes the new list and retires the old namespace.
	// If this regresses, a write queued before the user changed keys stores the old key's list once the lock
	// clears, or a current write is lost.
	test.each([
		["turns false", false, "rejected"],
		["stays true", true, "written"],
	] as const)("a write waiting for the lock whose proof %s", async (_label, stillCurrent, expected) => {
		await withTempDir(async dbPath => {
			seedLegacy(dbPath);
			const before = storedRows(dbPath);
			const earlier = claimModelCacheWrite();
			let current = true;
			const blocker = new Database(dbPath);
			const realRun = Database.prototype.run;
			const writerWaits = Promise.withResolvers<void>();
			const runSpy = spyOn(Database.prototype, "run").mockImplementation(function (
				this: Database,
				...args: Parameters<typeof realRun>
			) {
				try {
					return realRun.apply(this, args);
				} catch (error) {
					// Only the shared writer takes the lock without waiting, and it retries later.
					if (this !== blocker && args[0] === "BEGIN IMMEDIATE") writerWaits.resolve();
					throw error;
				}
			});
			try {
				blocker.run("BEGIN IMMEDIATE");
				const pending = writeOwn("writeModelCacheAsync", dbPath, 5_000, ["listed-model"], {
					supersedes: [LEGACY],
					proof: () => current,
				});
				await writerWaits.promise;
				current = stillCurrent;
				expect(storedRows(dbPath)).toEqual(before);
				blocker.run("COMMIT");
				expect(await pending).toBe(expected);
			} finally {
				runSpy.mockRestore();
				if (blocker.inTransaction) blocker.run("ROLLBACK");
				blocker.close();
			}
			if (expected === "rejected") {
				expect(storedRows(dbPath)).toEqual(before);
				expect(await writeClaimed(dbPath, earlier, 4_000, ["earlier-model"])).toBe("written");
			} else {
				expectRetired(dbPath);
				expect(ids(read(dbPath, OWN)?.models)).toEqual(["listed-model"]);
			}
		});
	});
});

describe("a resolution's cache writes", () => {
	// The persist of a successful listing retires the superseded namespace whether it stores a new list, finds
	// an equal one, or refreshes an equal one, and the result reports that outcome. Input: an old namespace,
	// stored again before each call, and three listings of the same list at a fixed clock, the same clock, and a
	// later clock; the superseded names include this resolver's own namespace. Expected: written, skipped and
	// refreshed in turn, the old namespace retired each time, the adjacent ones and this resolver's list kept.
	// If this regresses, an upgraded user keeps an old list that a listing already replaced.
	test("a successful listing retires the superseded namespace and reports its write", async () => {
		await withTempDir(async dbPath => {
			let clock = 10_000;
			const listing = options(dbPath, { supersedes: [LEGACY, OWN], proof: () => true, now: () => clock });
			for (const [expected, at] of [
				["written", 10_000],
				["skipped", 10_000],
				["refreshed", 20_000],
			] as const) {
				seedLegacy(dbPath);
				clock = at;
				const result = await resolveProviderModels(listing, "online");
				expect(result.writeOutcome).toBe(expected);
				expect(ids(result.models)).toEqual(["listed-model"]);
				expectRetired(dbPath);
				expect(ids(read(dbPath, OWN)?.models)).toEqual(["listed-model"]);
			}
		});
	});

	// Only the persist of a successful listing retires. Input: an old namespace and a superseded name, with a
	// refresh that fails and re-stores a list, a refresh that fails and keeps a retained roster, a refresh that
	// fails with another key's list standing in, and a models.dev answer while the endpoint fails with a
	// retained roster. Expected: each writes, the old namespace keeps every row, and only the models.dev answer
	// reports a write outcome, the payload row's. If this regresses, a failed refresh deletes the old list and
	// the user loses models the failed endpoint cannot list again.
	test.each(failedRefreshes)("%s retires nothing", async (_label, scenario) => {
		await withTempDir(async dbPath => {
			if (scenario.base) await resolveProviderModels(options(dbPath, scenario.base), "online");
			else writeModelCache(OTHER_KEY, Date.now(), [model("listed-model")], true, "fp", dbPath);
			seedLegacy(dbPath);
			const landedBefore = landedWrites();

			const result = await resolveProviderModels(
				options(dbPath, { ...scenario.base, ...scenario.refresh, supersedes: [LEGACY] }),
				"online",
			);
			expect(result.stale).toBe(true);
			expect(result.retainedRoster).toBe(scenario.retainedRoster);
			expect(result.writeOutcome).toBe(scenario.writeOutcome);
			expect(landedWrites()).toBeGreaterThan(landedBefore);
			expectKept(dbPath);
		});
	});

	// A false proof keeps a successful listing out of the cache, and a caller that declines the write gets no
	// write at all. Input: an old namespace and a successful listing, once with a false proof and once with
	// `shouldWriteCache` false. Expected: the listing is still returned; the first reports rejected, the second
	// reports no write; every row is as it was. If this regresses, a listing fetched for a key the user has
	// since removed is stored and offered again, or a declined write still replaces rows.
	test("a false proof or a declined write stores nothing", async () => {
		await withTempDir(async dbPath => {
			seedLegacy(dbPath);
			const before = storedRows(dbPath);
			const rejected = await resolveProviderModels(
				options(dbPath, { supersedes: [LEGACY], proof: () => false }),
				"online",
			);
			expect(rejected.writeOutcome).toBe("rejected");
			expect(ids(rejected.models)).toEqual(["listed-model"]);
			const declined = await resolveProviderModels(
				options(dbPath, { supersedes: [LEGACY], shouldWriteCache: () => false }),
				"online",
			);
			expect(declined.writeOutcome).toBeUndefined();
			expect(ids(declined.models)).toEqual(["listed-model"]);
			expect(storedRows(dbPath)).toEqual(before);
		});
	});
});
