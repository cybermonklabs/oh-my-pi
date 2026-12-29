import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { FACT_SESSION_READ_CAP, factRecall, recallEnhanced } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import {
	hashUnhashedContent,
	initBeam,
	makeFactsTrigramIndex,
	workingContentHash,
} from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import {
	exportToDict,
	forgetWorking,
	get,
	getContext,
	getGlobalWorkingStats,
	getWorkingStats,
	importFromDict,
	invalidate,
	remember,
	rememberBatch,
	scratchpadClear,
	scratchpadRead,
	scratchpadWrite,
	updateWorking,
} from "@oh-my-pi/pi-mnemopi/core/beam/store";
import type { BeamEvent, BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { EpisodicGraph } from "@oh-my-pi/pi-mnemopi/core/episodic-graph";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { openDatabase, transaction } from "@oh-my-pi/pi-mnemopi/db";
import { logger } from "@oh-my-pi/pi-utils";

const states: BeamMemoryState[] = [];

function makeState(sessionId = "session-a", events: BeamEvent[] = []): BeamMemoryState {
	const db = openDatabase(":memory:");
	initBeam(db);
	const state: BeamMemoryState = {
		db,
		dbPath: ":memory:",
		sessionId,
		authorId: "author-a",
		authorType: "user",
		channelId: "channel-a",
		useCloud: false,
		eventEmitter: event => {
			events.push(event);
		},
		pluginManager: {
			emit: event => {
				events.push({ ...event, type: `plugin:${event.type}` });
			},
		},
		annotations: null,
		triples: null,
		episodicGraph: null,
		veracityConsolidator: null,
		caches: { timestampParse: new Map(), extractionBuffer: [] },
		config: {
			workingMemoryLimit: 1000,
			workingMemoryTtlHours: 24,
			recencyHalflifeHours: 72,
			vecWeight: 0.5,
			ftsWeight: 0.3,
			importanceWeight: 0.2,
			useCloud: false,
			localLlmEnabled: false,
			maxEpisodeChars: 100_000,
		},
	};
	states.push(state);
	return state;
}

afterEach(() => {
	while (states.length > 0) states.pop()?.db.close();
});

describe("beam store free functions", () => {
	it("remembers one item, deduplicates exact content, emits events, and keeps FTS in sync", () => {
		const events: BeamEvent[] = [];
		const beam = makeState("session-a", events);

		const id = remember(beam, "User prefers terse answers", {
			source: "conversation",
			importance: 0.8,
			metadata: { topic: "style" },
			veracity: "stated",
		});
		const duplicate = remember(beam, "User prefers terse answers", {
			importance: 0.9,
			veracity: "unknown",
		});

		expect(duplicate).toBe(id);
		expect(events.map(event => event.type)).toEqual([
			"MEMORY_ADDED",
			"plugin:MEMORY_ADDED",
			"MEMORY_UPDATED",
			"plugin:MEMORY_UPDATED",
		]);
		const row = get(beam, id);
		expect(row?.memory_store).toBe("working");
		expect(row?.content).toBe("User prefers terse answers");
		expect(row?.importance).toBe(0.9);
		expect(row?.veracity).toBe("stated");

		const ftsRows = beam.db.prepare("SELECT id FROM fts_working WHERE fts_working MATCH ?").all("terse") as {
			id: string;
		}[];
		expect(ftsRows.map(row => row.id)).toEqual([id]);
	});

	it("batch remembers items and returns context ordered by global scope, importance, then recency", () => {
		const beam = makeState();
		// Timestamps must stay inside the 24h working-memory TTL or trimWorkingMemory
		// drops them, so anchor them to "now" rather than a fixed (and eventually
		// stale) calendar date. Order: low-priority oldest, global, high newest.
		const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
		const ids = rememberBatch(
			beam,
			[
				{ content: "Local low priority", importance: 0.1, timestamp: minutesAgo(3) },
				{
					content: "Global rule always include",
					importance: 0.2,
					scope: "global",
					timestamp: minutesAgo(2),
				},
				{ content: "Local high priority", importance: 0.9, timestamp: minutesAgo(1) },
			],
			{ veracity: "imported" },
		);

		expect(ids).toHaveLength(3);
		expect(getContext(beam, 3).map(row => row.content)).toEqual([
			"Global rule always include",
			"Local high priority",
			"Local low priority",
		]);
		expect(getWorkingStats(beam)).toMatchObject({ total: 3, count: 3 });
		expect(getGlobalWorkingStats(beam)).toMatchObject({ total: 3, count: 3 });
	});

	it("updates, invalidates, gets episodic fallback, forgets with authorized annotation cascade, and reports scoped stats", () => {
		const beam = makeState();
		const id = remember(beam, "Old wording", { importance: 0.2 });
		beam.db.prepare("INSERT INTO annotations (memory_id, kind, value) VALUES (?, 'mentions', 'Alice')").run(id);
		beam.db
			.prepare(
				"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance, metadata_json, veracity) VALUES (?, ?, 'sleep', ?, ?, 0.7, '{}', 'unknown')",
			)
			.run("episodic-1", "Episodic fallback", "2026-05-30T00:00:00.000Z", beam.sessionId);

		expect(updateWorking(beam, id, "New wording", 0.6)).toBe(true);
		expect(get(beam, id)?.content).toBe("New wording");
		expect(
			(
				beam.db.prepare("SELECT id FROM fts_working WHERE fts_working MATCH ?").all("New") as {
					id: string;
				}[]
			).map(row => row.id),
		).toEqual([id]);
		expect(get(beam, "episodic-1")?.memory_store).toBe("episodic");
		expect(getWorkingStats(beam, "author-a", "user", "channel-a")).toMatchObject({ total: 1 });
		expect(invalidate(beam, id, "replacement-1")).toBe(true);
		expect(getContext(beam, 10).some(row => row.id === id)).toBe(false);
		expect(forgetWorking(beam, id)).toBe(true);
		expect(get(beam, id)).toBeNull();
		expect(beam.db.prepare("SELECT COUNT(*) AS count FROM annotations WHERE memory_id = ?").get(id)).toEqual({
			count: 0,
		});
		expect(forgetWorking(beam, id)).toBe(false);
	});

	it("keeps scratchpad scoped to the active session", () => {
		const first = makeState("session-a");
		const second = makeState("session-b");
		const firstId = scratchpadWrite(first, "draft note");
		scratchpadWrite(second, "other session note");

		expect(firstId).toHaveLength(16);
		expect(scratchpadRead(first).map(row => row.content)).toEqual(["draft note"]);
		scratchpadClear(first);
		expect(scratchpadRead(first)).toEqual([]);
		expect(scratchpadRead(second).map(row => row.content)).toEqual(["other session note"]);
	});

	it("exports and imports working memory, episodic memory, scratchpad, and consolidation log idempotently", () => {
		const source = makeState("source-session");
		const id = remember(source, "Exported working memory", { veracity: "tool", importance: 0.75 });
		scratchpadWrite(source, "portable scratch");
		source.db
			.prepare(
				"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance, metadata_json, summary_of) VALUES ('episode-1', 'Exported episode', 'sleep', '2026-05-30T00:00:00.000Z', 'source-session', 0.6, '{}', ?)",
			)
			.run(id);
		source.db
			.prepare(
				"INSERT INTO consolidation_log (session_id, items_consolidated, summary_preview, created_at) VALUES ('source-session', 1, 'Exported', '2026-05-30T00:00:00.000Z')",
			)
			.run();

		const exported = exportToDict(source);
		expect(exported.working_memory as unknown[]).toHaveLength(1);
		expect(exported.scratchpad as unknown[]).toHaveLength(1);

		const dest = makeState("dest-session");
		expect(importFromDict(dest, exported)).toEqual({
			working_memory: { inserted: 1, skipped: 0, overwritten: 0 },
			episodic_memory: { inserted: 1, skipped: 0, overwritten: 0, embeddings_inserted: 0 },
			scratchpad: { inserted: 1, updated: 0 },
			consolidation_log: { inserted: 1 },
		});
		expect(importFromDict(dest, exported)).toMatchObject({
			working_memory: { inserted: 0, skipped: 1, overwritten: 0 },
			episodic_memory: { inserted: 0, skipped: 1, overwritten: 0 },
			scratchpad: { inserted: 0, updated: 1 },
			consolidation_log: { inserted: 1 },
		});
		expect(importFromDict(dest, exported, true)).toMatchObject({
			working_memory: { inserted: 0, skipped: 0, overwritten: 1 },
			episodic_memory: { inserted: 0, skipped: 0, overwritten: 1 },
		});
		expect(get(dest, id)?.content).toBe("Exported working memory");
		expect(dest.db.prepare("SELECT COUNT(*) AS count FROM scratchpad").get()).toEqual({ count: 1 });
		expect(scratchpadRead(dest).map(row => row.content)).toEqual([]);
	});

	it("keeps restored durable rows and cascades linked artifacts on trim, force-import, and forget (issue #4819)", () => {
		const beam = makeState("trim-4819");
		// EpisodicGraph owns the `gists` / `graph_edges` schema; init it so the
		// cascade can be exercised end to end on the shared connection.
		new EpisodicGraph({ db: beam.db, dbPath: ":memory:" });
		const oldTimestamp = new Date(Date.now() - 1000 * 3_600_000).toISOString();
		const countOf = (sql: string, ...params: (string | number | null)[]): number => {
			const row = beam.db.prepare(sql).get(...params) as { count: number };
			return row.count;
		};
		const seedArtifacts = (memoryId: string): void => {
			beam.db
				.prepare("INSERT INTO annotations (memory_id, kind, value) VALUES (?, 'mentions', 'Alice')")
				.run(memoryId);
			beam.db
				.prepare("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[0.1]', 't')")
				.run(memoryId);
			beam.db
				.prepare(
					"INSERT INTO facts (fact_id, session_id, subject, predicate, object, source_msg_id) VALUES (?, 'trim-4819', 'Alice', 'is', 'User', ?)",
				)
				.run(`fact-${memoryId}`, memoryId);
			beam.db
				.prepare(
					"INSERT INTO memoria_facts (session_id, fact_type, key, value, source_memory_id) VALUES ('trim-4819', 'name', 'name', 'Alice', ?)",
				)
				.run(memoryId);
			beam.db
				.prepare("INSERT INTO gists (id, text, memory_id) VALUES (?, 'g', ?)")
				.run(`gist_${memoryId}`, memoryId);
			beam.db
				.prepare("INSERT INTO graph_edges (source, target, edge_type) VALUES (?, ?, 'ctx')")
				.run(memoryId, `gist_${memoryId}`);
			beam.db
				.prepare("INSERT INTO graph_edges (source, target, edge_type) VALUES (?, ?, 'rel')")
				.run(`gist_${memoryId}`, `fact-${memoryId}`);
		};
		const artifactCount = (memoryId: string): number =>
			countOf("SELECT COUNT(*) AS count FROM annotations WHERE memory_id = ?", memoryId) +
			countOf("SELECT COUNT(*) AS count FROM memory_embeddings WHERE memory_id = ?", memoryId) +
			countOf("SELECT COUNT(*) AS count FROM facts WHERE source_msg_id = ?", memoryId) +
			countOf("SELECT COUNT(*) AS count FROM memoria_facts WHERE source_memory_id = ?", memoryId) +
			countOf("SELECT COUNT(*) AS count FROM gists WHERE memory_id = ?", memoryId) +
			countOf(
				"SELECT COUNT(*) AS count FROM graph_edges WHERE source = ? OR target = ? OR source = ? OR target = ?",
				memoryId,
				memoryId,
				`gist_${memoryId}`,
				`gist_${memoryId}`,
			);

		// (1) Restored durable row: old timestamp, consolidated_at NULL, IMPORTED tier.
		const durableId = "restored-durable";
		beam.db
			.prepare(
				"INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, trust_tier, consolidated_at) VALUES (?, 'canonical fact', 'backup', ?, 'trim-4819', 0.9, 'IMPORTED', NULL)",
			)
			.run(durableId, oldTimestamp);
		seedArtifacts(durableId);

		// (2) Transient scratch row: old timestamp, consolidated_at NULL, STATED tier.
		const transientId = "transient-scratch";
		beam.db
			.prepare(
				"INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, trust_tier, consolidated_at) VALUES (?, 'idle chatter', 'conversation', ?, 'trim-4819', 0.2, 'STATED', NULL)",
			)
			.run(transientId, oldTimestamp);
		seedArtifacts(transientId);

		// A normal write triggers the automatic trim.
		remember(beam, "a fresh conversational note", { source: "conversation" });

		// Durable row survives with all artifacts intact.
		expect(get(beam, durableId)?.content).toBe("canonical fact");
		expect(artifactCount(durableId)).toBe(7);

		// Transient old row is trimmed and every linked artifact cascades.
		expect(get(beam, durableId) === null).toBe(false);
		expect(countOf("SELECT COUNT(*) AS count FROM working_memory WHERE id = ?", transientId)).toBe(0);
		expect(artifactCount(transientId)).toBe(0);

		// (3) forgetWorking cascades every linked artifact, not just annotations.
		expect(forgetWorking(beam, durableId)).toBe(true);
		expect(artifactCount(durableId)).toBe(0);
	});

	it("marks imported working memory as consolidated so restored banks survive trim (issue #4819)", () => {
		const dest = makeState("import-4819");
		const oldTimestamp = new Date(Date.now() - 1000 * 3_600_000).toISOString();
		importFromDict(
			dest,
			{
				working_memory: [
					{
						id: "restored-import",
						content: "durable restored fact",
						timestamp: oldTimestamp,
						session_id: "import-4819",
						trust_tier: "STATED",
						consolidated_at: null,
					},
				],
			},
			true,
		);
		const importedRow = dest.db
			.prepare("SELECT consolidated_at FROM working_memory WHERE id = 'restored-import'")
			.get() as { consolidated_at: string | null };
		expect(importedRow.consolidated_at).not.toBeNull();

		remember(dest, "a fresh note", { source: "conversation" });
		expect(get(dest, "restored-import")?.content).toBe("durable restored fact");
	});

	it("force-import overwrite cleans stale linked artifacts of the replaced row (issue #4819)", () => {
		const dest = makeState("import-overwrite-4819");
		const id = "overwrite-me";
		dest.db
			.prepare(
				"INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, trust_tier) VALUES (?, 'stale', 'backup', '2020-01-01T00:00:00.000Z', 'import-overwrite-4819', 0.5, 'IMPORTED')",
			)
			.run(id);
		dest.db.prepare("INSERT INTO annotations (memory_id, kind, value) VALUES (?, 'mentions', 'Stale')").run(id);
		dest.db
			.prepare("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[0.9]', 'old')")
			.run(id);
		dest.db
			.prepare(
				"INSERT INTO facts (fact_id, session_id, subject, predicate, object, source_msg_id) VALUES ('stale-fact', 'import-overwrite-4819', 'a', 'is', 'b', ?)",
			)
			.run(id);

		importFromDict(
			dest,
			{
				working_memory: [
					{ id, content: "fresh replacement", session_id: "import-overwrite-4819", trust_tier: "IMPORTED" },
				],
			},
			true,
		);

		expect(get(dest, id)?.content).toBe("fresh replacement");
		const staleArtifacts =
			(
				dest.db.prepare("SELECT COUNT(*) AS count FROM annotations WHERE memory_id = ?").get(id) as {
					count: number;
				}
			).count +
			(
				dest.db.prepare("SELECT COUNT(*) AS count FROM memory_embeddings WHERE memory_id = ?").get(id) as {
					count: number;
				}
			).count +
			(
				dest.db.prepare("SELECT COUNT(*) AS count FROM facts WHERE source_msg_id = ?").get(id) as {
					count: number;
				}
			).count;
		expect(staleArtifacts).toBe(0);
	});

	// If this regresses, the trim after a save reads in a deferred transaction (its own, or an empty batch's that it
	// joins), and another process's memory saved between the trim's read and its delete fails that delete with
	// `database is locked`.
	it.each([
		["a memory", (beam: BeamMemoryState) => remember(beam, "note 3"), 2],
		["an empty batch", (beam: BeamMemoryState) => rememberBatch(beam, []), 3],
	] as const)(
		"trims working memory after %s when another process saves between the trim's read and its delete",
		(_label, save, stored) => {
			const dir = mkdtempSync(join(tmpdir(), "mnemopi-trim-race-"));
			try {
				const dbPath = join(dir, "mnemopi.db");
				const beam = makeState("session-a");
				beam.db.close();
				beam.db = openDatabase(dbPath);
				initBeam(beam.db);
				beam.config = { ...beam.config, workingMemoryLimit: 2 };
				const insert = beam.db.prepare(
					"INSERT INTO working_memory (id, content, timestamp, session_id) VALUES (?, ?, ?, 'session-a')",
				);
				for (let i = 1; i <= stored; i++) {
					insert.run(`wm-${i}`, `note ${i}`, new Date(Date.now() - (10 - i) * 1000).toISOString());
				}
				insert.finalize();
				const other = new Database(dbPath);
				other.run("PRAGMA busy_timeout = 0");
				let otherSave = "not attempted";
				const prepare = beam.db.prepare.bind(beam.db);
				const spy = spyOn(beam.db, "prepare").mockImplementation(((sql: string) => {
					const statement = prepare(sql);
					if (!sql.includes("rowid NOT IN")) return statement;
					const all = statement.all.bind(statement);
					statement.all = ((...params: Parameters<typeof all>) => {
						const rows = all(...params);
						try {
							other.run(
								"INSERT INTO working_memory (id, content, timestamp, session_id) VALUES ('wm-other', 'from another process', ?, 'session-b')",
								[new Date().toISOString()],
							);
							otherSave = "saved";
						} catch (error) {
							otherSave = String((error as { code?: unknown }).code);
						}
						return rows;
					}) as typeof statement.all;
					return statement;
				}) as typeof beam.db.prepare);
				let saved: unknown;
				try {
					saved = save(beam);
				} finally {
					spy.mockRestore();
				}

				// The trim holds the write lock from its start, so the other process's save waits for it instead.
				expect(otherSave).toMatch(/^SQLITE_BUSY/);
				const kept = beam.db.query("SELECT id FROM working_memory WHERE session_id = 'session-a'").all() as {
					id: string;
				}[];
				const newest = typeof saved === "string" ? [`wm-${stored}`, saved] : [`wm-${stored - 1}`, `wm-${stored}`];
				expect(kept.map(row => row.id).sort()).toEqual(newest.sort());
				other.close();
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});

describe("store written by an earlier release", () => {
	it("retires summaries, finds duplicates and recalls facts by substring once it opens", () => {
		const beam = makeState("session-a");
		// Remove what this release adds, leaving the schema an earlier release wrote.
		for (const statement of [
			"DROP TRIGGER em_summary_ai",
			"DROP TRIGGER em_summary_au",
			"DROP TRIGGER em_summary_ad",
			"DROP TABLE episodic_summary_sources",
			"DROP TRIGGER wm_content_hash_au",
			"DROP INDEX idx_wm_unhashed",
			"DROP INDEX idx_wm_session_content_hash",
			"ALTER TABLE working_memory DROP COLUMN content_hash",
			"DROP TRIGGER facts_trigram_ai",
			"DROP TRIGGER facts_trigram_ad",
			"DROP TRIGGER facts_trigram_au",
			"DROP TABLE fts_facts_trigram",
		]) {
			beam.db.run(statement);
		}
		const timestamp = new Date().toISOString();
		const insertWorking = beam.db.prepare(
			"INSERT INTO working_memory (id, content, timestamp, session_id) VALUES (?, ?, ?, 'session-a')",
		);
		insertWorking.run("wm-a", "Orchid deploys from the violet branch", timestamp);
		insertWorking.run("wm-b", "Jasmine releases need signed artifacts", timestamp);
		beam.db.run(
			"INSERT INTO episodic_memory (id, content, session_id, summary_of) VALUES ('ep-ab', 'Orchid and jasmine release notes', 'session-a', 'wm-a,wm-b')",
		);
		beam.db.run(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES ('fact-rollout', 'session-a', 'team', 'runs', 'weekly rollouts')",
		);

		initBeam(beam.db);

		expect(remember(beam, "Orchid deploys from the violet branch")).toBe("wm-a");
		expect(invalidate(beam, "wm-b", "wm-b2")).toBe(true);
		expect(get(beam, "ep-ab")?.superseded_by).toBe("wm-b2");
		expect(factRecall(beam, "rollout", 5).map(fact => fact.fact_id)).toEqual(["fact-rollout"]);
	});

	// If this regresses, the first open after the upgrade hashes every working memory before it returns.
	it("hashes the working memories of a store made before content_hash in steps after it opens", () => {
		const beam = makeState("session-a");
		for (const statement of [
			"DROP TRIGGER wm_content_hash_au",
			"DROP INDEX idx_wm_session_content_hash",
			"DROP INDEX idx_wm_unhashed",
			"ALTER TABLE working_memory DROP COLUMN content_hash",
		]) {
			beam.db.run(statement);
		}
		const insertWorking = beam.db.prepare(
			"INSERT INTO working_memory (id, content, timestamp, session_id) VALUES (?, ?, ?, 'session-a')",
		);
		const timestamp = new Date().toISOString();
		for (let i = 0; i < 1_200; i++) insertWorking.run(`wm-${i}`, `note ${i}`, timestamp);
		const unhashed = () =>
			(beam.db.query("SELECT count(*) AS n FROM working_memory WHERE content_hash IS NULL").get() as { n: number })
				.n;

		initBeam(beam.db);
		expect(unhashed()).toBe(1_200);
		expect(remember(beam, "note 7")).toBe("wm-7");

		let steps = 0;
		while (hashUnhashedContent(beam.db) > 0) steps++;
		expect(steps).toBe(3);
		expect(unhashed()).toBe(0);
		expect(beam.db.query("SELECT content_hash FROM working_memory WHERE id = 'wm-7'").get()).toEqual({
			content_hash: workingContentHash("note 7"),
		});
		expect(remember(beam, "note 7")).toBe("wm-7");
	});

	/** A file store whose `count` working memories hold no `content_hash`, as an earlier release left them. */
	function makeUnhashedStore(dbPath: string, count: number): void {
		const first = new BeamMemory({ sessionId: "session-a", dbPath });
		const insertWorking = first.db.prepare(
			"INSERT INTO working_memory (id, content, timestamp, session_id) VALUES (?, ?, ?, 'session-a')",
		);
		first.db.transaction(() => {
			for (let i = 0; i < count; i++) insertWorking.run(`wm-${i}`, `note ${i}`, new Date().toISOString());
		})();
		insertWorking.finalize();
		first.close();
	}

	const unhashedCount = (beam: BeamMemory) =>
		(beam.db.query("SELECT count(*) AS n FROM working_memory WHERE content_hash IS NULL").get() as { n: number }).n;

	// If this regresses, a background hash step that meets another writer's lock blocks the event loop for the
	// connection's whole busy timeout (5 s). SQLite's busy handler waits on the real clock, so the probe does too.
	it("runs a 10 ms timer on time while another connection holds the write lock during the hash backfill", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-hash-busy-"));
		try {
			const dbPath = join(dir, "mnemopi.db");
			makeUnhashedStore(dbPath, 600);
			const beam = new BeamMemory({ sessionId: "session-a", dbPath });
			const writer = new Database(dbPath);
			writer.exec("BEGIN IMMEDIATE");
			let elapsed: number;
			try {
				const scheduled = performance.now();
				elapsed = await new Promise<number>(resolve => {
					setTimeout(() => resolve(performance.now() - scheduled), 10);
				});
			} finally {
				writer.exec("ROLLBACK");
				writer.close();
			}
			expect(elapsed).toBeLessThan(500);
			beam.finishContentHashBackfill();
			expect(unhashedCount(beam)).toBe(0);
			beam.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// If this regresses, every open of a store this release already migrated takes the write lock for its migrations,
	// so it waits on, and past its busy timeout fails under, any other process that is writing.
	it("begins no transaction of this release's migrations when it opens a store it already migrated", () => {
		const beam = makeState("session-a");
		const transaction = spyOn(beam.db, "transaction");
		try {
			initBeam(beam.db);
			expect(transaction).not.toHaveBeenCalled();
		} finally {
			transaction.mockRestore();
		}
	});

	// If this regresses, every open of a store with nothing to hash walks all of `working_memory` under the write
	// lock, holding up every other writer of the store meanwhile.
	it("takes no write lock in the hash backfill of a store with nothing to hash", () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-hash-none-"));
		try {
			const dbPath = join(dir, "mnemopi.db");
			const first = new BeamMemory({ sessionId: "session-a", dbPath });
			remember(first, "note 1");
			first.close();

			const beam = new BeamMemory({ sessionId: "session-a", dbPath });
			const transaction = spyOn(beam.db, "transaction");
			try {
				beam.finishContentHashBackfill();
				expect(transaction).not.toHaveBeenCalled();
			} finally {
				transaction.mockRestore();
			}
			beam.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// If this regresses, a hash backfill that fails for a reason other than a busy store stops with no trace.
	it("logs once and stops when a hash step fails for a reason other than a busy store", () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-hash-fail-"));
		try {
			const dbPath = join(dir, "mnemopi.db");
			makeUnhashedStore(dbPath, 600);
			const broken = new Database(dbPath);
			broken.run(
				"CREATE TRIGGER refuse_hash BEFORE UPDATE OF content_hash ON working_memory BEGIN SELECT RAISE(ABORT, 'refused'); END",
			);
			broken.close();

			const beam = new BeamMemory({ sessionId: "session-a", dbPath });
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				beam.finishContentHashBackfill();
				expect(warn).toHaveBeenCalledTimes(1);
			} finally {
				warn.mockRestore();
			}
			expect(unhashedCount(beam)).toBe(600);
			beam.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// If this regresses, every open decides whether hashing is left by reading every working memory.
	it("decides whether hashing is left from the index of unhashed rows alone", () => {
		const beam = new BeamMemory({ sessionId: "session-a", dbPath: ":memory:" });
		try {
			for (let i = 0; i < 50; i++) remember(beam, `note ${i}`);
			const plans = plansNaming(beam, "working_memory", () => beam.finishContentHashBackfill());
			expect(plans.length).toBeGreaterThan(0);
			expect(plans.filter(detail => !/\bidx_wm_unhashed\b/.test(detail))).toEqual([]);
		} finally {
			beam.close();
		}
	});

	// If this regresses, a `Mnemopi` served from a database its caller keeps open runs the hash backfill on the
	// handle it closed, and the store's rows stay unhashed.
	it("hashes the rows of a database a Mnemopi caller keeps open", () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-hash-given-db-"));
		try {
			const dbPath = join(dir, "mnemopi.db");
			makeUnhashedStore(dbPath, 600);
			const db = openDatabase(dbPath);
			const memory = new Mnemopi({ db, noEmbeddings: true, llm: false });
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				memory.beam.finishContentHashBackfill();
				expect(warn).not.toHaveBeenCalled();
			} finally {
				warn.mockRestore();
			}
			memory.close();
			expect(db.query("SELECT count(*) AS n FROM working_memory WHERE content_hash IS NULL").get()).toEqual({
				n: 0,
			});
			db.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// A guard: at 20,000 rows, ten times the largest real bank, two sessions that start at once on a bank an earlier
	// release made both open, on this release and on the ones before it. It breaks if a first-open write grows long
	// enough at that size to hold the other session past its 5 s busy timeout. Larger banks are a known limit.
	it("lets two processes open a store made by an earlier release at once", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-first-open-two-"));
		try {
			const dbPath = join(dir, "mnemopi.db");
			const first = new BeamMemory({ sessionId: "session-a", dbPath });
			first.close();
			const earlier = new Database(dbPath);
			for (const statement of [
				"DROP TRIGGER em_summary_ai",
				"DROP TRIGGER em_summary_au",
				"DROP TRIGGER em_summary_ad",
				"DROP TABLE episodic_summary_sources",
				"DROP TRIGGER wm_content_hash_au",
				"DROP INDEX idx_wm_session_content_hash",
				"DROP INDEX idx_wm_unhashed",
				"ALTER TABLE working_memory DROP COLUMN content_hash",
				"DROP TRIGGER facts_trigram_ai",
				"DROP TRIGGER facts_trigram_ad",
				"DROP TRIGGER facts_trigram_au",
				"DROP TABLE fts_facts_trigram",
				"DROP INDEX idx_facts_session_id",
				"DROP INDEX IF EXISTS idx_facts_scope",
				"DROP INDEX idx_mem_emb_model",
				"DROP INDEX idx_memoria_facts_source",
				"DROP INDEX idx_memoria_timelines_source",
				"DROP INDEX idx_memoria_instructions_source",
				"DROP INDEX idx_memoria_preferences_source",
				"DROP INDEX idx_memoria_kg_source",
				"DROP INDEX idx_gists_memory_id",
			]) {
				earlier.run(statement);
			}
			const timestamp = new Date().toISOString();
			const working = earlier.prepare(
				"INSERT INTO working_memory (id, content, timestamp, session_id) VALUES (?, ?, ?, 'session-a')",
			);
			const episodic = earlier.prepare(
				"INSERT INTO episodic_memory (id, content, session_id, summary_of) VALUES (?, ?, 'session-a', ?)",
			);
			const fact = earlier.prepare(
				"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES (?, 'session-a', ?, 'runs', ?)",
			);
			earlier.transaction(() => {
				for (let i = 0; i < 20_000; i++) {
					working.run(`wm-${i}`, `note ${i} about the deploy of service ${i % 97}`, timestamp);
					episodic.run(`ep-${i}`, `summary ${i}`, `wm-${i},wm-${(i + 1) % 20_000}`);
					fact.run(`fact-${i}`, `team ${i % 31}`, `weekly rollouts of service ${i % 97}`);
				}
			})();
			earlier.close();

			const script = join(dir, "session.ts");
			writeFileSync(
				script,
				`import { BeamMemory } from ${JSON.stringify(join(import.meta.dir, "../src/core/beam/index.ts"))};
new BeamMemory({ sessionId: "session-a", dbPath: process.argv[2] }).close();
console.log("opened");
`,
			);
			const sessions = [0, 1].map(() =>
				Bun.spawn([process.execPath, script, dbPath], { stdout: "pipe", stderr: "pipe" }),
			);
			const outputs = await Promise.all(sessions.map(session => new Response(session.stdout).text()));
			const exits = await Promise.all(sessions.map(session => session.exited));
			expect({ outputs, exits }).toEqual({ outputs: ["opened\n", "opened\n"], exits: [0, 0] });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

/** The query plan of each statement `act` runs on `beam.db` that names `table`. */
function plansNaming(beam: BeamMemoryState, table: string, act: () => void): string[] {
	const query = spyOn(beam.db, "query");
	const run = spyOn(beam.db, "run");
	let statements: string[];
	try {
		act();
		statements = [...query.mock.calls, ...run.mock.calls].map(call => String(call[0]));
	} finally {
		query.mockRestore();
		run.mockRestore();
	}
	return statements
		.filter(sql => new RegExp(`\\b${table}\\b`).test(sql) && !/^\s*(PRAGMA|EXPLAIN)/i.test(sql))
		.flatMap(sql =>
			(beam.db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail),
		);
}

describe("reads by a short token or an id with no entry", () => {
	// If this regresses, recalling facts by a word part of one or two letters reads every stored fact.
	it("reads facts for a two-letter word part through the session index", () => {
		const beam = makeState("session-a");
		beam.db.run(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES ('fact-xy', 'session-a', 'team', 'ships', 'abxycd builds')",
		);

		const plans = plansNaming(beam, "facts", () => {
			factRecall(beam, "xy", 5);
		});

		expect(plans.some(detail => /^SEARCH facts USING (COVERING )?INDEX idx_facts_session_id\b/.test(detail))).toBe(
			true,
		);
		expect(plans.filter(detail => /^SCAN facts\b/.test(detail))).toEqual([]);
	});

	// If this regresses, invalidating a memory whose id holds no entry (only commas) reads every
	// episodic summary, or no longer retires the summaries whose empty entries its id matches.
	it("retires the summaries an id of commas matches through the link table", () => {
		const beam = makeState("session-a");
		remember(beam, "Orchid deploys from the violet branch", { memoryId: "," });
		beam.db.run(
			"INSERT INTO episodic_memory (id, content, session_id, summary_of) VALUES ('ep-empty', 'Two empty entries', 'session-a', ',,')",
		);

		const plans = plansNaming(beam, "episodic_memory", () => {
			expect(invalidate(beam, ",", "replacement")).toBe(true);
		});

		expect(get(beam, "ep-empty")?.superseded_by).toBe("replacement");
		expect(plans.filter(detail => /^SCAN episodic_memory\b/.test(detail))).toEqual([]);
	});
});

describe("the index of gists by memory id", () => {
	// If this regresses, forgetting or trimming a working memory reads every gist in the store to delete its own.
	it("serves the delete of a forgotten memory's gists", () => {
		const beam = makeState("session-a");
		const graph = new EpisodicGraph({ db: beam.db, dbPath: ":memory:" });
		const id = remember(beam, "Orchid deploys from the violet branch");
		graph.storeGist(graph.extractGist("Orchid deploys from the violet branch", id), id);

		const plans = plansNaming(beam, "gists", () => {
			expect(forgetWorking(beam, id)).toBe(true);
		});

		expect(graph.getGist(`gist_${id}`)).toBeNull();
		expect(plans.filter(detail => /^SCAN gists\b/.test(detail))).toEqual([]);
		expect(plans.some(detail => /^SEARCH gists USING (COVERING )?INDEX idx_gists_memory_id\b/.test(detail))).toBe(
			true,
		);
	});

	// If this regresses, opening the graph of a store another process is writing waits on that write to make the
	// index, or never makes it.
	it("is made without waiting for another process's write lock, and once the lock is free", () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-gist-index-"));
		const dbPath = join(dir, "mnemopi.db");
		const db = openDatabase(dbPath);
		const index = db.query("SELECT name FROM sqlite_master WHERE name = 'idx_gists_memory_id'");
		try {
			new EpisodicGraph({ db });
			// The graph schema of an earlier release: every table and index but this one.
			db.run("DROP INDEX IF EXISTS idx_gists_memory_id");
			const writer = new Database(dbPath);
			writer.run("BEGIN IMMEDIATE");
			try {
				const started = performance.now();
				new EpisodicGraph({ db });
				expect(performance.now() - started).toBeLessThan(1_000);
				expect(index.all()).toEqual([]);
			} finally {
				writer.run("ROLLBACK");
				writer.close();
			}
			new EpisodicGraph({ db });
			expect(index.all()).toEqual([{ name: "idx_gists_memory_id" }]);
		} finally {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("fact recall's substring fallback on a bank where other sessions hold the token", () => {
	/** The facts `factRecall`'s fallback should keep: a scan of the session's facts with the `LIKE` test, in rowid order. */
	function scanned(beam: BeamMemoryState, token: string, limit: number): string[] {
		const pattern = `%${token}%`;
		return beam.db
			.query<{ fact_id: string }, [string, string, string, string, number]>(
				"SELECT fact_id FROM facts WHERE (subject LIKE ? OR predicate LIKE ? OR object LIKE ?) AND session_id = ? ORDER BY rowid LIMIT ?",
			)
			.all(pattern, pattern, pattern, beam.sessionId, limit)
			.map(row => row.fact_id);
	}

	// If this regresses, a small session's substring recall walks every posting of the token in the
	// whole bank, slower than the full scan it replaced, or a large session's reads all its facts.
	it("reads a small session through the session index and a session over the cap through the trigram index", () => {
		const small = makeState("session-a");
		const insert = small.db.prepare(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES (?, ?, 'team', 'runs', ?)",
		);
		small.db.transaction(() => {
			for (let i = 0; i < FACT_SESSION_READ_CAP + 10; i++)
				insert.run(`fact-b-${i}`, "session-b", `weekly rollouts ${i}`);
			insert.run("fact-a-match", "session-a", "nightly rollouts");
			for (let i = 0; i < 20; i++) insert.run(`fact-a-${i}`, "session-a", `canary builds ${i}`);
		})();
		const large: BeamMemoryState = { ...small, sessionId: "session-b" };
		const trigramRead = (detail: string) => /\bfts_facts_trigram VIRTUAL TABLE\b/.test(detail);

		let smallFacts: string[] = [];
		const smallPlans = plansNaming(small, "facts", () => {
			smallFacts = factRecall(small, "rollout", 5).map(fact => fact.id);
		});
		let largeFacts: string[] = [];
		const largePlans = plansNaming(large, "facts", () => {
			largeFacts = factRecall(large, "rollout", 5).map(fact => fact.id);
		});

		expect(
			smallPlans.some(detail => /^SEARCH facts USING (COVERING )?INDEX idx_facts_session_id\b/.test(detail)),
		).toBe(true);
		expect(smallPlans.filter(trigramRead)).toEqual([]);
		expect(smallFacts).toEqual(scanned(small, "rollout", 5));
		expect(largePlans.some(trigramRead)).toBe(true);
		expect(largePlans.filter(detail => /^SCAN facts\b/.test(detail))).toEqual([]);
		expect(largeFacts).toEqual(scanned(large, "rollout", 5));
	});
});

describe("fact-id read path (issue #4725)", () => {
	function insertFact(
		beam: BeamMemoryState,
		factId: string,
		sessionId: string,
		subject: string,
		predicate: string,
		object: string,
		confidence = 0.9,
	): void {
		beam.db
			.prepare(
				"INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, confidence) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(factId, sessionId, subject, predicate, object, "2026-05-30T00:00:00.000Z", confidence);
	}

	it("resolves an id surfaced by fact recall to a read-only fact row", async () => {
		const beam = makeState();
		insertFact(beam, "fact-postgres", beam.sessionId, "service", "uses", "postgres database", 0.91);

		const results = await recallEnhanced(beam, "postgres", 5, { includeFacts: true });
		const surfaced = results.find(result => result.source === "facts");
		expect(surfaced?.id).toBe("fact-postgres");

		// memory://<id> reads and memory_edit both resolve ids via get(); a
		// surfaced fact id must not be a dead end.
		const row = get(beam, "fact-postgres");
		expect(row).toMatchObject({
			id: "fact-postgres",
			content: "service uses postgres database",
			source: "facts",
			importance: 0.91,
			session_id: beam.sessionId,
			memory_store: "fact",
		});
		expect(JSON.parse(String(row?.metadata))).toMatchObject({
			subject: "service",
			predicate: "uses",
			object: "postgres database",
		});
	});

	it("keeps fact reads session-scoped like fact recall, honoring explicit global scope", () => {
		const beam = makeState();
		insertFact(beam, "fact-other", "session-other", "service", "uses", "postgres database");
		expect(get(beam, "fact-other")).toBeNull();

		beam.db.run("ALTER TABLE facts ADD COLUMN scope TEXT DEFAULT 'session'");
		beam.db.run("UPDATE facts SET scope = 'global' WHERE fact_id = 'fact-other'");
		expect(get(beam, "fact-other")?.memory_store).toBe("fact");
	});

	it("keeps working rows first on id collision and never deletes facts via forgetWorking", () => {
		const beam = makeState();
		insertFact(beam, "shared-id", beam.sessionId, "service", "uses", "postgres database");
		const workingId = remember(beam, "working row shadowing a fact id");
		beam.db.prepare("UPDATE working_memory SET id = ? WHERE id = ?").run("shared-id", workingId);

		expect(get(beam, "shared-id")?.memory_store).toBe("working");

		expect(forgetWorking(beam, "fact-missing")).toBe(false);
		expect(forgetWorking(beam, "shared-id")).toBe(true);
		expect(get(beam, "shared-id")?.memory_store).toBe("fact");
	});
});

describe("a fact stored again", () => {
	// If this regresses, storing a fact id again leaves postings in the full-text indexes of `facts`
	// for text its row no longer holds: FTS5's integrity check fails, and a search of either index
	// finds the fact by words it no longer holds.
	it("keeps both full-text indexes of facts in step with the stored row", () => {
		const beam = makeState();
		const graph = new EpisodicGraph({ db: beam.db, dbPath: ":memory:" });
		const fact = {
			id: "fact_mem-1_0",
			subject: "service",
			predicate: "uses",
			object: "amber lantern",
			timestamp: "2026-05-30T00:00:00.000Z",
			confidence: 0.9,
		};
		graph.storeFact(fact, "mem-1", beam.sessionId);
		graph.storeFact({ ...fact, object: "violet kettle" }, "mem-1", beam.sessionId);

		const { rowid } = beam.db.query("SELECT rowid FROM facts WHERE fact_id = ?").get(fact.id) as { rowid: number };
		for (const index of ["fts_facts", "fts_facts_trigram"]) {
			expect(() => beam.db.run(`INSERT INTO ${index}(${index}, rank) VALUES ('integrity-check', 1)`)).not.toThrow();
			const matches = (phrase: string): number[] =>
				(beam.db.query(`SELECT rowid FROM ${index} WHERE ${index} MATCH ?`).all(phrase) as { rowid: number }[]).map(
					row => row.rowid,
				);
			expect(matches('"amber"')).toEqual([]);
			expect(matches('"violet"')).toEqual([rowid]);
		}
	});

	// If this regresses, a store of a fact that fails inside a caller's transaction, which goes on
	// and commits, has deleted the fact it was to replace.
	it("keeps the stored fact when storing it again fails inside a caller's transaction", () => {
		const beam = makeState();
		const graph = new EpisodicGraph({ db: beam.db, dbPath: ":memory:" });
		const fact = {
			id: "fact_mem-1_0",
			subject: "service",
			predicate: "uses",
			object: "amber lantern",
			timestamp: "2026-05-30T00:00:00.000Z",
			confidence: 0.9,
		};
		graph.storeFact(fact, "mem-1", beam.sessionId);
		transaction(beam.db, () => {
			expect(() =>
				graph.storeFact({ ...fact, subject: null as unknown as string }, "mem-1", beam.sessionId),
			).toThrow(/NOT NULL/);
		});

		expect(graph.getFact(fact.id)?.object).toBe("amber lantern");
	});
});

describe("a trigram index that holds postings of replaced facts", () => {
	/** The trigram index's definition before it kept no per-row sizes. */
	const EARLIER_TRIGRAM_DDL =
		"CREATE VIRTUAL TABLE fts_facts_trigram USING fts5(subject, predicate, object, content='facts', tokenize='trigram case_sensitive 0')";

	function trigramIntegrityCheck(db: Database): void {
		db.run("INSERT INTO fts_facts_trigram(fts_facts_trigram, rank) VALUES ('integrity-check', 1)");
	}

	function trigramMatches(db: Database, word: string): number[] {
		return db
			.query<{ rowid: number }, [string]>("SELECT rowid FROM fts_facts_trigram WHERE fts_facts_trigram MATCH ?")
			.all(`"${word}"`)
			.map(row => row.rowid);
	}

	/** The index as the earlier definition and a fact stored again with a replace left it; returns the fact's rowid. */
	function makeStale(db: Database): number {
		db.run("DROP TABLE fts_facts_trigram");
		db.run(EARLIER_TRIGRAM_DDL);
		db.run("INSERT INTO fts_facts_trigram(fts_facts_trigram) VALUES ('rebuild')");
		const store = db.prepare(
			"INSERT OR REPLACE INTO facts (fact_id, session_id, subject, predicate, object) VALUES ('fact-1', 'session-a', 'service', 'uses', ?)",
		);
		store.run("amber lantern");
		store.run("violet kettle");
		expect(() => trigramIntegrityCheck(db)).toThrow();
		return db.query<{ rowid: number }, []>("SELECT rowid FROM facts WHERE fact_id = 'fact-1'").get()?.rowid ?? -1;
	}

	function expectRepaired(db: Database, rowid: number): void {
		expect(() => trigramIntegrityCheck(db)).not.toThrow();
		expect(trigramMatches(db, "amber")).toEqual([]);
		expect(trigramMatches(db, "violet")).toEqual([rowid]);
	}

	// If this regresses, a store opened by the release whose `storeFact` replaced rows keeps their
	// postings in the trigram index for good.
	it("is made again at the next open", () => {
		const beam = makeState("session-a");
		const rowid = makeStale(beam.db);

		initBeam(beam.db);

		expectRepaired(beam.db, rowid);
	});

	// If this regresses, the open waits on another process's write for the rebuild, or never makes it.
	it("is made again without waiting for another process's write lock, and once the lock is free", () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-trigram-repair-"));
		const db = openDatabase(join(dir, "mnemopi.db"));
		try {
			initBeam(db);
			const rowid = makeStale(db);
			const writer = new Database(join(dir, "mnemopi.db"));
			writer.run("BEGIN IMMEDIATE");
			try {
				const started = performance.now();
				makeFactsTrigramIndex(db);
				expect(performance.now() - started).toBeLessThan(1_000);
				// The integrity check is a write, so under the held lock only a read shows the index left as it was.
				expect(db.query("SELECT sql FROM sqlite_master WHERE name = 'fts_facts_trigram'").get()).toEqual({
					sql: EARLIER_TRIGRAM_DDL,
				});
			} finally {
				writer.run("ROLLBACK");
				writer.close();
			}
			makeFactsTrigramIndex(db);
			expectRepaired(db, rowid);
		} finally {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	// If this regresses, a store whose rebuild fails (here: the disk is full) no longer opens.
	it("leaves the store as it was when the rebuild fails, and is made again later", () => {
		const beam = makeState("session-a");
		const rowid = makeStale(beam.db);
		// Rows the index lacks, so its rebuild needs pages the store does not have yet.
		beam.db.run("DROP TRIGGER facts_trigram_ai");
		const insert = beam.db.prepare(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES (?, 'session-a', 'team', 'keeps', ?)",
		);
		beam.db.transaction(() => {
			for (let i = 0; i < 2_000; i++) insert.run(`unindexed-${i}`, `pewter compass ${i}`);
		})();
		beam.db.run(`CREATE TRIGGER facts_trigram_ai AFTER INSERT ON facts BEGIN
			INSERT INTO fts_facts_trigram(rowid, subject, predicate, object) VALUES (new.rowid, new.subject, new.predicate, new.object);
		END`);
		const { page_count } = beam.db.query<{ page_count: number }, []>("PRAGMA page_count").get() ?? { page_count: 0 };
		beam.db.run(`PRAGMA max_page_count = ${page_count}`);

		expect(() => makeFactsTrigramIndex(beam.db)).not.toThrow();
		expect(() => trigramIntegrityCheck(beam.db)).toThrow();

		beam.db.run("PRAGMA max_page_count = 1073741823");
		makeFactsTrigramIndex(beam.db);
		expectRepaired(beam.db, rowid);
	});
});

describe("consolidated memory retirement", () => {
	it("keeps retired facts out of recall without retiring unrelated memories", async () => {
		const memory = new Mnemopi({ dbPath: ":memory:", noEmbeddings: true, llm: false });
		try {
			const timestamp = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
			const retired = memory.remember("Orchid deployment requires the violet release branch.", {
				source: "retired",
				timestamp,
			});
			const sibling = memory.remember("Jasmine releases require signed artifacts.", {
				source: "retired",
				timestamp,
			});
			const kept = memory.remember("Cobalt backup requires quarterly recovery drills.", {
				source: "kept",
				timestamp,
			});
			memory.sleep();
			const recall = (query: string) => memory.recallEnhanced(query, 5, { includeFacts: true });
			expect((await recall("orchid")).map(row => row.id)).toEqual([retired]);

			expect(memory.beam.invalidate(retired)).toBe(true);

			expect(await recall("orchid")).toEqual([]);
			expect((await recall("cobalt")).map(row => row.id)).toEqual([kept]);
			expect((await recall("jasmine")).map(row => row.id)).toEqual([sibling]);
		} finally {
			memory.close();
		}
	});

	it("rolls back source retirement when a linked summary cannot be retired", async () => {
		const memory = new Mnemopi({ dbPath: ":memory:", noEmbeddings: true, llm: false });
		try {
			const id = memory.remember("Orchid deployment requires the violet release branch.", {
				timestamp: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString(),
			});
			memory.sleep();
			memory.db.run(`
				CREATE TEMP TRIGGER prevent_summary_retirement
				BEFORE UPDATE OF valid_until ON episodic_memory
				BEGIN SELECT RAISE(ABORT, 'blocked episode retirement'); END
			`);

			expect(() => memory.beam.invalidate(id)).toThrow("blocked episode retirement");
			expect((await memory.recallEnhanced("orchid")).map(row => row.id)).toEqual([id]);
		} finally {
			memory.close();
		}
	});
});
