import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	getModelCacheWriteStats,
	type ModelCacheWriteOutcome,
	readModelCache,
	writeModelCache,
	writeModelCacheAsync,
} from "@oh-my-pi/pi-catalog/model-cache";
import { type ModelManagerOptions, resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const baseUrl = "https://scoped-write.example.invalid/v1";
const TTL_MS = 3_600_000;
/** The list a current-scope write stores, the exact old name it retires, and a name that only starts with it. */
const CURRENT = "custom:scoped-v2:current";
const LEGACY = "custom:scoped-v1";
const ADJACENT = "custom:scoped-v1:adjacent";

function spec(id: string): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "custom",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	};
}

const bundled = spec("bundled-model");

/**
 * What this contract adds to both cache writers, after their present parameters: the exact old list names a write
 * retires in its transaction, and the write's proof, a synchronous check that its answer is still current.
 */
interface ScopedWrite {
	supersedes?: readonly string[];
	proof?: () => boolean;
}
type SyncWriter = (...args: [...Parameters<typeof writeModelCache>, ScopedWrite?]) => ModelCacheWriteOutcome;
type AsyncWriter = (
	...args: [...Parameters<typeof writeModelCacheAsync>, ScopedWrite?]
) => Promise<ModelCacheWriteOutcome>;
const writeScoped = writeModelCache as unknown as SyncWriter;
const writeScopedAsync = writeModelCacheAsync as unknown as AsyncWriter;

/** The same two options on a model manager, which passes them to its writes. */
type ScopedManagerOptions = ModelManagerOptions<Api> & {
	supersedes?: readonly string[];
	proof?: () => boolean;
};

/** Whether a write's outcome stored its row or found it already stored. */
const landed = (outcome: ModelCacheWriteOutcome) => ["written", "refreshed", "skipped"].includes(outcome);

const sortedIds = (models: readonly { id: string }[]) => models.map(model => model.id).sort();

let tempDir = "";
let dbPath = "";

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-scoped-write-"));
	dbPath = path.join(tempDir, "models.db");
});

afterEach(async () => {
	await removeWithRetries(tempDir);
});

/** Stores `ids` as the list `name`, as an earlier build did. */
function plant(name: string, ids: string[], updatedAt = 1_000): void {
	writeModelCache(
		name,
		updatedAt,
		ids.map(id => buildModel(spec(id))),
		true,
		"fp",
		dbPath,
	);
}

/** The stored list `name` as the database holds it: its rows, freshness and authority. */
function rowOf(name: string) {
	const db = new Database(dbPath, { readonly: true });
	try {
		const payload = db
			.query<{ updated_at: number; authoritative: number; models: string }, [string]>(
				"SELECT updated_at, authoritative, models FROM model_cache WHERE provider_id = ?",
			)
			.get(name);
		const side = db
			.query<{ updated_at: number; authoritative: number }, [string]>(
				"SELECT updated_at, authoritative FROM model_cache_freshness WHERE provider_id = ?",
			)
			.get(name);
		if (!payload) return side ? { ids: undefined, freshness: side } : undefined;
		return {
			ids: (JSON.parse(payload.models) as { id: string }[]).map(model => model.id),
			updatedAt: payload.updated_at,
			authoritative: payload.authoritative,
			freshness: side ?? undefined,
		};
	} finally {
		db.close();
	}
}

/** Lets `count` turns of the event loop run. */
async function turns(count: number): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Resolves once `count` rows wait for the cache writer, checking at each turn of the event loop. */
async function untilQueued(count: number): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (getModelCacheWriteStats().queuedWrites < count) {
		if (Date.now() > deadline) throw new Error(`fewer than ${count} cache writes ever queued`);
		await turns(1);
	}
}

/** Runs `body` while another connection holds the database's write lock, and releases the lock after it. */
async function underLock<T>(body: (release: () => void) => Promise<T>): Promise<T> {
	const lock = new Database(dbPath);
	try {
		lock.run("BEGIN IMMEDIATE");
		return await body(() => lock.run("COMMIT"));
	} finally {
		if (lock.inTransaction) lock.run("ROLLBACK");
		lock.close();
	}
}

describe("another credential's list (35)", () => {
	// A manager may still be given another credential's list as a stale stand-in (`cacheFallback`). That list is no
	// answer for this credential: after its own request fails, or in an offline read, the result is stale, carries no
	// retained roster, and keeps the bundled model next to the stand-in's rows; what it stores is not authoritative.
	// If this regresses, a stand-in list prunes the bundled catalog and counts as the new credential's roster.
	test.each([
		["after its own request fails", "online"],
		["in an offline read", "offline"],
	] as const)(
		"another credential's stand-in list is stale and names no roster: %s",
		async (_title, strategy) => {
			const owner = (cacheProviderId: string, listed: ModelSpec<"openai-completions">[] | null) => ({
				providerId: "custom",
				cacheDbPath: dbPath,
				cacheProviderId,
				staticModels: [bundled],
				dynamicModelsAuthoritative: true,
				fetchDynamicModels: async () => listed,
			});
			const listedA = await resolveProviderModels(owner("custom:scoped:key-a", [spec("listed-a")]), "online");
			expect(sortedIds(listedA.models)).toEqual(["listed-a"]);
			const result = await resolveProviderModels(
				{ ...owner("custom:scoped:key-b", null), cacheFallback: { prefix: "custom:scoped:", baseUrl } },
				strategy,
			);
			expect({
				retainedRoster: result.retainedRoster ?? false,
				stale: result.stale,
				ids: sortedIds(result.models),
				storedAuthority:
					readModelCache("custom:scoped:key-b", TTL_MS, Date.now, dbPath)?.payloadAuthoritative ?? false,
			}).toEqual({ retainedRoster: false, stale: true, ids: ["bundled-model", "listed-a"], storedAuthority: false });
		},
		120_000,
	);
});

describe("retiring an exact old list (45)", () => {
	// A write that carries `supersedes` removes those exact old names, payload and freshness, in the transaction
	// that stores its own list; a name that only starts with an old one stays. It does so for a new payload
	// (`written`), an equal payload with new freshness (`refreshed`) and a stored row already equal (`skipped`), in
	// the sync writer and in the async one, and a read in this process afterwards finds no old list. If this
	// regresses, an old list stays readable after the upgrade, or a write removes lists it does not own.
	test.each([
		["sync", "written"],
		["sync", "refreshed"],
		["sync", "skipped"],
		["async", "written"],
		["async", "refreshed"],
		["async", "skipped"],
	] as const)(
		"a %s %s write retires its exact old list",
		async (writer, outcome) => {
			plant(LEGACY, ["legacy-row"]);
			plant(ADJACENT, ["adjacent-row"]);
			const models = [buildModel(spec("current-row"))];
			if (outcome !== "written") writeModelCache(CURRENT, 1_000, models, true, "fp", dbPath);
			const updatedAt = outcome === "skipped" ? 1_000 : 2_000;
			// A read in this process before the write, which the write must not leave answering.
			expect(readModelCache(LEGACY, TTL_MS, () => 1_000, dbPath)?.models.map(model => model.id)).toEqual([
				"legacy-row",
			]);
			const scoped = { supersedes: [LEGACY] };
			const result =
				writer === "sync"
					? writeScoped(CURRENT, updatedAt, models, true, "fp", dbPath, [], undefined, scoped)
					: await writeScopedAsync(
							CURRENT,
							updatedAt,
							models,
							true,
							"fp",
							dbPath,
							[],
							undefined,
							undefined,
							undefined,
							scoped,
						);
			expect({
				outcome: result,
				legacy: rowOf(LEGACY),
				read: readModelCache(LEGACY, TTL_MS, () => 1_000, dbPath)?.models.map(model => model.id),
				adjacent: rowOf(ADJACENT)?.ids,
				current: rowOf(CURRENT)?.ids,
			}).toEqual({
				outcome,
				legacy: undefined,
				read: undefined,
				adjacent: ["adjacent-row"],
				current: ["current-row"],
			});
		},
		120_000,
	);

	// Only a successful listing's own write retires. A failed refresh's fallback write, a retained roster's writes,
	// an aborted write and a write a later one supersedes leave the old list exactly as it was. If this regresses, a
	// failed or abandoned refresh removes the only list a reader of the old name has.
	test.each([
		["a failed refresh's fallback write", "fallback"],
		["a retained roster's writes", "retained"],
		["a write aborted while it waits", "aborted"],
		["a write a later one supersedes", "superseded"],
	] as const)(
		"%s leaves the old list",
		async (_title, kind) => {
			const manager = (listed: ModelSpec<"openai-completions">[] | null): ScopedManagerOptions => ({
				providerId: "custom",
				cacheDbPath: dbPath,
				cacheProviderId: CURRENT,
				staticModels: [bundled],
				dynamicModelsAuthoritative: kind === "retained",
				fetchDynamicModels: async () => listed,
				supersedes: [LEGACY],
			});
			if (kind === "retained") {
				await resolveProviderModels({ ...manager([spec("current-row")]), supersedes: undefined }, "online");
			} else if (kind === "fallback") {
				writeModelCache(CURRENT, Date.now(), [buildModel(spec("current-row"))], false, "fp", dbPath);
			}
			plant(LEGACY, ["legacy-row"]);
			const before = rowOf(LEGACY);
			const scoped = { supersedes: [LEGACY] };
			const models = [buildModel(spec("current-row"))];
			if (kind === "fallback" || kind === "retained") {
				const result = await resolveProviderModels(manager(null), "online");
				expect(sortedIds(result.models)).toContain("current-row");
			} else if (kind === "aborted") {
				const outcome = await underLock(async release => {
					const queued = getModelCacheWriteStats().queuedWrites;
					const controller = new AbortController();
					const write = writeScopedAsync(
						CURRENT,
						2_000,
						models,
						true,
						"fp",
						dbPath,
						[],
						undefined,
						controller.signal,
						undefined,
						scoped,
					);
					await untilQueued(queued + 1);
					controller.abort();
					release();
					return await write;
				});
				expect(outcome).toBe("aborted");
			} else {
				const outcomes = await underLock(async release => {
					const queued = getModelCacheWriteStats().queuedWrites;
					const first = writeScopedAsync(
						CURRENT,
						2_000,
						models,
						true,
						"fp",
						dbPath,
						[],
						undefined,
						undefined,
						undefined,
						scoped,
					);
					await untilQueued(queued + 1);
					release();
					// A later write lands in the same turn, before the queued one can take the lock.
					const later = writeModelCache(CURRENT, 3_000, [buildModel(spec("later-row"))], true, "fp", dbPath);
					return [await first, later];
				});
				expect({ outcomes, stored: rowOf(CURRENT)?.ids }).toEqual({
					outcomes: ["superseded", "written"],
					stored: ["later-row"],
				});
			}
			expect(rowOf(LEGACY)).toEqual(before);
		},
		120_000,
	);

	// A write that waits behind another connection's write lock changes nothing while it waits: the old list reads
	// as it was, through the connection that holds the lock. Once the lock is released the write lands and retires
	// the old list. If this regresses, a reader sees the old list gone before the new one is stored, or the old
	// list outlives the write.
	test("a write waiting behind a lock retires the old list only when it lands", async () => {
		plant(LEGACY, ["legacy-row"]);
		const lock = new Database(dbPath);
		let whileWaiting: string[] | undefined;
		let outcome: ModelCacheWriteOutcome | undefined;
		try {
			lock.run("BEGIN IMMEDIATE");
			const queued = getModelCacheWriteStats().queuedWrites;
			const write = writeScopedAsync(
				CURRENT,
				2_000,
				[buildModel(spec("current-row"))],
				true,
				"fp",
				dbPath,
				[],
				undefined,
				undefined,
				undefined,
				{ supersedes: [LEGACY] },
			);
			await untilQueued(queued + 1);
			const row = lock
				.query<{ models: string }, [string]>("SELECT models FROM model_cache WHERE provider_id = ?")
				.get(LEGACY);
			whileWaiting = row ? (JSON.parse(row.models) as { id: string }[]).map(model => model.id) : undefined;
			lock.run("COMMIT");
			outcome = await write;
		} finally {
			if (lock.inTransaction) lock.run("ROLLBACK");
			lock.close();
		}
		expect({ whileWaiting, outcome, legacy: rowOf(LEGACY), current: rowOf(CURRENT)?.ids }).toEqual({
			whileWaiting: ["legacy-row"],
			outcome: "written",
			legacy: undefined,
			current: ["current-row"],
		});
	}, 120_000);

	// A manager passes `supersedes` to the write of a successful listing, for a new list and for one equal to the
	// stored list, so the old name is gone after either. If this regresses, a refresh whose list did not change
	// leaves the old list behind.
	test.each([
		["a new list", "new"],
		["a list equal to the stored one", "equal"],
	] as const)(
		"a manager's successful listing retires the old list: %s",
		async (_title, step) => {
			const manager = (supersedes?: readonly string[]): ScopedManagerOptions => ({
				providerId: "custom",
				cacheDbPath: dbPath,
				cacheProviderId: CURRENT,
				staticModels: [bundled],
				dynamicModelsAuthoritative: true,
				fetchDynamicModels: async () => [spec("current-row")],
				supersedes,
			});
			if (step === "equal") await resolveProviderModels(manager(), "online");
			plant(LEGACY, ["legacy-row"]);
			plant(ADJACENT, ["adjacent-row"]);
			await resolveProviderModels(manager([LEGACY]), "online");
			expect({ legacy: rowOf(LEGACY), adjacent: rowOf(ADJACENT)?.ids, current: rowOf(CURRENT)?.ids }).toEqual({
				legacy: undefined,
				adjacent: ["adjacent-row"],
				current: ["current-row"],
			});
		},
		120_000,
	);
});

describe("a write's proof (48)", () => {
	// A queued write checks its proof inside the transaction, just before it changes anything. A proof that fails
	// while the write waits behind another connection's lock leaves no row, no freshness and the old list. A proof
	// that holds lands the row (control), and retires the old list in the same transaction. If this regresses, a
	// write whose answer went stale while it waited stores it anyway.
	test.each([
		["a proof that fails while the write waits", "fails"],
		["a proof that holds", "holds"],
		["a proof that holds retires the old list", "retires"],
	] as const)(
		"a queued write checks its proof in the transaction: %s",
		async (_title, step) => {
			plant(LEGACY, ["legacy-row"]);
			let current = true;
			const outcome = await underLock(async release => {
				const queued = getModelCacheWriteStats().queuedWrites;
				const write = writeScopedAsync(
					CURRENT,
					2_000,
					[buildModel(spec("current-row"))],
					true,
					"fp",
					dbPath,
					[],
					undefined,
					undefined,
					undefined,
					{ supersedes: [LEGACY], proof: () => current },
				);
				await untilQueued(queued + 1);
				current = step !== "fails";
				release();
				return await write;
			});
			const result = { landed: landed(outcome), current: rowOf(CURRENT)?.ids, legacy: rowOf(LEGACY)?.ids };
			if (step === "holds") {
				expect({ landed: result.landed, current: result.current }).toEqual({
					landed: true,
					current: ["current-row"],
				});
				return;
			}
			expect(result).toEqual(
				step === "retires"
					? { landed: true, current: ["current-row"], legacy: undefined }
					: { landed: false, current: undefined, legacy: ["legacy-row"] },
			);
		},
		120_000,
	);

	// A write whose proof fails counts as no stored answer: it leaves no claim, so a write called before it still
	// lands instead of losing to it. That holds for a queued write and for one whose row equals the stored row (the
	// early equal-write shortcut). If this regresses, a stale write makes a current one resolve `superseded` and the
	// current answer is never stored.
	test.each([
		["a queued write", "queued"],
		["a write equal to the stored row", "equal"],
	] as const)(
		"a write whose proof fails supersedes no earlier write: %s",
		async (_title, kind) => {
			// The old list also creates the cache's tables before another connection takes the write lock.
			plant(LEGACY, ["legacy-row"]);
			if (kind === "equal") writeModelCache(CURRENT, 1_000, [buildModel(spec("equal-row"))], true, "fp", dbPath);
			let current = true;
			const [earlier, stale] = await underLock(async release => {
				const queued = getModelCacheWriteStats().queuedWrites;
				const earlier = writeModelCacheAsync(CURRENT, 2_000, [buildModel(spec("earlier-row"))], true, "fp", dbPath);
				await untilQueued(queued + 1);
				const models = [buildModel(spec(kind === "equal" ? "equal-row" : "stale-row"))];
				const stale = writeScopedAsync(
					CURRENT,
					kind === "equal" ? 1_000 : 3_000,
					models,
					true,
					"fp",
					dbPath,
					[],
					undefined,
					undefined,
					undefined,
					// The equal write's proof has already failed when it is called; the queued one's fails while it waits.
					{ proof: kind === "equal" ? () => false : () => current },
				);
				if (kind === "queued") await untilQueued(queued + 2);
				current = false;
				release();
				return await Promise.all([earlier, stale]);
			});
			expect({ earlier, staleLanded: landed(stale), stored: rowOf(CURRENT)?.ids }).toEqual({
				earlier: "written",
				staleLanded: false,
				stored: ["earlier-row"],
			});
		},
		120_000,
	);

	// The sync writer checks the proof before its equality check and its transaction: a failed proof writes nothing.
	// If this regresses, a startup or tool write stores an answer its owner no longer stands behind.
	test("the sync writer stores nothing under a failed proof", () => {
		plant(LEGACY, ["legacy-row"]);
		const outcome = writeScoped(
			CURRENT,
			2_000,
			[buildModel(spec("current-row"))],
			true,
			"fp",
			dbPath,
			[],
			undefined,
			{
				supersedes: [LEGACY],
				proof: () => false,
			},
		);
		expect({ landed: landed(outcome), current: rowOf(CURRENT), legacy: rowOf(LEGACY)?.ids }).toEqual({
			landed: false,
			current: undefined,
			legacy: ["legacy-row"],
		});
	});

	// A manager passes its write proof to every write of the pass. A listing whose proof fails while its write waits
	// behind a lock stores nothing and retires nothing; with the proof holding, the same write lands (control) and
	// retires the old list. If this regresses, a pass fenced while its write waited stores the fenced answer.
	test.each([
		["a proof that fails while the write waits", "fails"],
		["a proof that holds", "holds"],
		["a proof that holds retires the old list", "retires"],
	] as const)(
		"a manager's write carries its proof: %s",
		async (_title, step) => {
			plant(LEGACY, ["legacy-row"]);
			let current = true;
			const options: ScopedManagerOptions = {
				providerId: "custom",
				cacheDbPath: dbPath,
				cacheProviderId: CURRENT,
				staticModels: [bundled],
				dynamicModelsAuthoritative: true,
				fetchDynamicModels: async () => [spec("current-row")],
				supersedes: [LEGACY],
				proof: () => current,
			};
			await underLock(async release => {
				const queued = getModelCacheWriteStats().queuedWrites;
				const pass = resolveProviderModels(options, "online");
				await untilQueued(queued + 1);
				current = step !== "fails";
				release();
				await pass;
			});
			const result = { current: rowOf(CURRENT)?.ids, legacy: rowOf(LEGACY)?.ids };
			if (step === "holds") {
				expect(result.current).toEqual(["current-row"]);
				return;
			}
			expect(result).toEqual(
				step === "retires"
					? { current: ["current-row"], legacy: undefined }
					: { current: undefined, legacy: ["legacy-row"] },
			);
		},
		120_000,
	);
});
