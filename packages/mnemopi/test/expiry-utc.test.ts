import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consolidateToEpisodic, sleep } from "@oh-my-pi/pi-mnemopi/core/beam/consolidate";
import { factRecall } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import { currentEmbeddingModel } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { EpisodicGraph } from "@oh-my-pi/pi-mnemopi/core/episodic-graph";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { PolyphonicRecallEngine } from "@oh-my-pi/pi-mnemopi/core/polyphonic-recall";
import { expiryRetiresAt, normalizeExpiry, UNPARSEABLE_EXPIRY } from "@oh-my-pi/pi-mnemopi/util/datetime";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `instant` spelled in the local time of a fixed UTC offset: `…T03:30:00.000-02:00` for 05:30Z, `…+0200` when `basic`. */
function spellAtOffset(instant: Date, offsetMinutes: number, basic = false): string {
	const local = new Date(instant.getTime() + offsetMinutes * 60_000).toISOString().slice(0, -1);
	const abs = Math.abs(offsetMinutes);
	const hh = String(Math.floor(abs / 60)).padStart(2, "0");
	const mm = String(abs % 60).padStart(2, "0");
	return `${local}${offsetMinutes < 0 ? "-" : "+"}${hh}${basic ? "" : ":"}${mm}`;
}

function openMemory(dbPath = ":memory:"): Mnemopi {
	return new Mnemopi({ dbPath, noEmbeddings: true, llm: false });
}

describe("memory expiry policy: null never expires, a parsed value expires at its UTC instant, any other value counts as expired", () => {
	it("normalizes every spelling Date.parse reads, and stores the rest as expired", () => {
		expect(normalizeExpiry("2026-12-18T03:30:00.000-02:00")).toBe("2026-12-18T05:30:00.000Z");
		expect(normalizeExpiry("2026-12-18T07:30:00+0200")).toBe("2026-12-18T05:30:00.000Z");
		expect(normalizeExpiry("2026-12-18T05:30:00Z")).toBe("2026-12-18T05:30:00.000Z");
		expect(normalizeExpiry("2026-12-18T05:30:00")).toBe("2026-12-18T05:30:00.000Z");
		expect(normalizeExpiry("2026-12-18 05:30:00")).toBe("2026-12-18T05:30:00.000Z");
		expect(normalizeExpiry("2026-12-18")).toBe("2026-12-18T00:00:00.000Z");
		expect(normalizeExpiry(new Date("2026-12-18T05:30:00.000Z"))).toBe("2026-12-18T05:30:00.000Z");
		expect(normalizeExpiry("+010000-01-01T00:00:00.000Z")).toBe("+010000-01-01T00:00:00.000Z");
		expect(normalizeExpiry("9999-99-99T00:00:00.000Z")).toBe(UNPARSEABLE_EXPIRY);
		expect(normalizeExpiry("")).toBe(UNPARSEABLE_EXPIRY);
		expect(normalizeExpiry("0000-nope")).toBe(UNPARSEABLE_EXPIRY);
		expect(normalizeExpiry("someday")).toBe(UNPARSEABLE_EXPIRY);
		expect(normalizeExpiry(null)).toBeNull();
		expect(normalizeExpiry(undefined)).toBeNull();
	});

	it("orders expiries by the instant they retire their memory, an unparseable one first", () => {
		const keys = [
			"+010000-01-01T00:00:00.000Z",
			"2026-12-18T07:30:00+0200",
			"",
			"2026-12-18T05:00:00.000Z",
			null,
		].map(expiryRetiresAt);
		expect(keys).toEqual([
			Date.parse("+010000-01-01T00:00:00.000Z"),
			Date.parse("2026-12-18T05:30:00.000Z"),
			Number.NEGATIVE_INFINITY,
			Date.parse("2026-12-18T05:00:00.000Z"),
			null,
		]);
	});

	it("recalls a memory by its expiry instant, however the expiry is spelled", async () => {
		const memory = openMemory();
		try {
			const soon = new Date(Date.now() + 30 * 60_000);
			const ago = new Date(Date.now() - 30 * 60_000);
			const ids = {
				futureZ: memory.remember("Quartz rollout note one", { validUntil: soon.toISOString() }),
				futureMinus2: memory.remember("Quartz rollout note two", { validUntil: spellAtOffset(soon, -120) }),
				futureBasic: memory.remember("Quartz rollout note three", { validUntil: spellAtOffset(soon, 120, true) }),
				pastZ: memory.remember("Quartz rollout note four", { validUntil: ago.toISOString() }),
				pastPlus2: memory.remember("Quartz rollout note five", { validUntil: spellAtOffset(ago, 120) }),
				pastBasic: memory.remember("Quartz rollout note six", { validUntil: spellAtOffset(ago, -120, true) }),
				empty: memory.remember("Quartz rollout note seven", { validUntil: "" }),
				never: memory.remember("Quartz rollout note eight"),
			};

			const recalled = (await memory.recall("quartz rollout note", 20)).map(row => row.id).toSorted();
			expect(recalled).toEqual([ids.futureBasic, ids.futureMinus2, ids.futureZ, ids.never].toSorted());
			const stored = (id: string) =>
				(
					memory.db.query("SELECT valid_until FROM working_memory WHERE id = ?").get(id) as {
						valid_until: string | null;
					}
				).valid_until;
			expect(stored(ids.futureMinus2)).toBe(soon.toISOString());
			expect(stored(ids.futureBasic)).toBe(soon.toISOString());
			expect(stored(ids.empty)).toBe(UNPARSEABLE_EXPIRY);
			expect(stored(ids.never)).toBeNull();
		} finally {
			memory.close();
		}
	});

	it("stores imported and consolidated expiries by the same policy", () => {
		const memory = openMemory();
		try {
			memory.beam.importFromDict({
				working_memory: [{ id: "imported-working", content: "w", valid_until: "2026-12-18T07:30:00+0200" }],
				episodic_memory: [{ id: "imported-episode", content: "e", valid_until: "" }],
			});
			const episode = consolidateToEpisodic(memory.beam, "summary", [], "consolidation", 0.6, {
				validUntil: "2026-12-18T03:30:00.000-02:00",
			});
			const read = (table: string, id: string) =>
				(memory.db.query(`SELECT valid_until FROM ${table} WHERE id = ?`).get(id) as { valid_until: string })
					.valid_until;
			expect(read("working_memory", "imported-working")).toBe("2026-12-18T05:30:00.000Z");
			expect(read("episodic_memory", "imported-episode")).toBe(UNPARSEABLE_EXPIRY);
			expect(read("episodic_memory", episode)).toBe("2026-12-18T05:30:00.000Z");
		} finally {
			memory.close();
		}
	});

	it("rewrites stored expiries by the same policy when a bank opens, once", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-expiry-"));
		dirs.push(dir);
		const dbPath = join(dir, "bank.db");
		const soon = new Date(Date.now() + 30 * 60_000);
		const ago = new Date(Date.now() - 30 * 60_000);
		// A bank an older client wrote, storing each expiry as given.
		const old = new Database(dbPath, { create: true, readwrite: true });
		initBeam(old);
		const insertWorking = old.prepare(
			"INSERT INTO working_memory (id, content, session_id, scope, valid_until) VALUES (?, ?, 'default', 'global', ?)",
		);
		const rows: [string, string | null][] = [
			["future-minus2", spellAtOffset(soon, -120)],
			["future-basic", spellAtOffset(soon, 120, true)],
			["past-plus2", spellAtOffset(ago, 120)],
			["past-basic", spellAtOffset(ago, -120, true)],
			["no-millis", "2099-01-01T00:00:00Z"],
			["date-only", "2099-01-01"],
			["empty", ""],
			["garbage", "0000-nope"],
			["already-utc", "2099-01-01T00:00:00.000Z"],
			["never", null],
		];
		for (const [id, validUntil] of rows) insertWorking.run(id, `Quartz rollout note ${id}`, validUntil);
		old.run(
			"INSERT INTO episodic_memory (id, content, session_id, summary_of, valid_until) VALUES ('episode', 'e', 'default', '', ?)",
			[spellAtOffset(soon, 120, true)],
		);
		old.close();

		const memory = openMemory(dbPath);
		try {
			const stored = Object.fromEntries(
				(
					memory.db.query("SELECT id, valid_until FROM working_memory").all() as {
						id: string;
						valid_until: string | null;
					}[]
				).map(row => [row.id, row.valid_until]),
			);
			expect(stored).toEqual({
				"future-minus2": soon.toISOString(),
				"future-basic": soon.toISOString(),
				"past-plus2": ago.toISOString(),
				"past-basic": ago.toISOString(),
				"no-millis": "2099-01-01T00:00:00.000Z",
				"date-only": "2099-01-01T00:00:00.000Z",
				empty: UNPARSEABLE_EXPIRY,
				garbage: UNPARSEABLE_EXPIRY,
				"already-utc": "2099-01-01T00:00:00.000Z",
				never: null,
			});
			expect(memory.db.query("SELECT valid_until FROM episodic_memory WHERE id = 'episode'").get()).toEqual({
				valid_until: soon.toISOString(),
			});
			const recalled = (await memory.recall("quartz rollout note", 20)).map(row => row.id).toSorted();
			expect(recalled).toEqual(["already-utc", "date-only", "future-basic", "future-minus2", "never", "no-millis"]);
		} finally {
			memory.close();
		}

		// A second open finds nothing to rewrite and writes nothing.
		const again = new Database(dbPath, { readwrite: true });
		try {
			const before = (again.query("SELECT total_changes() AS n").get() as { n: number }).n;
			initBeam(again);
			expect((again.query("SELECT total_changes() AS n").get() as { n: number }).n).toBe(before);
		} finally {
			again.close();
		}
	}, 120_000);

	it("applies the policy to rows an older client writes after the bank opened, in recall, fact recall and the cache", async () => {
		const memory = openMemory();
		try {
			memory.beam.config.enhancedRecall = true;
			const ago = new Date(Date.now() - 30 * 60_000);
			const insert = memory.db.prepare(
				"INSERT INTO working_memory (id, content, session_id, scope, valid_until) VALUES (?, ?, ?, 'global', ?)",
			);
			// Not normalized: written straight into the open bank, as an older client would.
			insert.run("live", "Quartz rollout note live", memory.beam.sessionId, null);
			insert.run("past-plus2", "Quartz rollout note past", memory.beam.sessionId, spellAtOffset(ago, 120));
			insert.run("garbage", "Quartz rollout note garbage", memory.beam.sessionId, "0000-nope");
			insert.run("empty", "Quartz rollout note empty", memory.beam.sessionId, "");
			const insertFact = memory.db.prepare(
				"INSERT INTO facts (fact_id, session_id, subject, predicate, object, confidence, source_msg_id) VALUES (?, ?, 'quartz rollout', 'uses', ?, 0.8, ?)",
			);
			for (const id of ["live", "past-plus2", "garbage", "empty"])
				insertFact.run(`fact-${id}`, memory.beam.sessionId, `canary ${id}`, id);

			const options = { includeFacts: false, queryEmbedding: null };
			const first = await memory.beam.recallEnhanced("quartz rollout note", 10, options);
			expect(first.map(row => row.id)).toEqual(["live"]);
			const put = spyOn(memory.beam.caches.queryCache!, "put");
			const second = await memory.beam.recallEnhanced("quartz rollout note", 10, options);
			expect(second.map(row => row.id)).toEqual(["live"]);
			// The fresh ranking and the cache check agree, so the second query is a cache hit.
			expect(put).not.toHaveBeenCalled();
			expect(factRecall(memory.beam, "quartz rollout uses", 10).map(row => row.id)).toEqual(["fact-live"]);
		} finally {
			memory.close();
		}
	});

	/**
	 * Writes `rows` straight into an open in-memory bank, as an older client would (no
	 * normalization, no reopen), with one fact and one embedding per row, and returns what each
	 * reader shows, for linear and for polyphonic recall. The query is temporal ("recent") and
	 * carries an embedding, so polyphonic recall's temporal and vector voices, which find and
	 * hydrate rows apart from the linear ranking, see every row.
	 */
	async function readersOverOldWriterRows(rows: readonly (readonly [string, string | null])[]) {
		const ids = (results: readonly unknown[]) =>
			results.map(row => String((row as { id: unknown }).id).replace(/^fact-/, "")).toSorted();
		const seen: Record<string, Record<string, string[]>> = {};
		for (const polyphonicRecall of [false, true]) {
			const memory = new Mnemopi({
				dbPath: ":memory:",
				noEmbeddings: true,
				llm: false,
				polyphonicRecall,
				enhancedRecall: true,
			});
			try {
				const insert = memory.db.prepare(
					"INSERT INTO working_memory (id, content, session_id, scope, timestamp, valid_until) VALUES (?, ?, ?, 'global', ?, ?)",
				);
				const insertEmbedding = memory.db.prepare(
					"INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[1,0,0]', ?)",
				);
				const insertFact = memory.db.prepare(
					"INSERT INTO facts (fact_id, session_id, subject, predicate, object, confidence, source_msg_id) VALUES (?, ?, 'quartz rollout', 'uses', ?, 0.8, ?)",
				);
				for (const [id, validUntil] of rows) {
					insert.run(
						id,
						`Recent quartz rollout note ${id}`,
						memory.beam.sessionId,
						new Date().toISOString(),
						validUntil,
					);
					insertEmbedding.run(id, currentEmbeddingModel());
					insertFact.run(`fact-${id}`, memory.beam.sessionId, `canary ${id}`, id);
				}
				const options = { includeFacts: false, queryEmbedding: [1, 0, 0] };
				seen[`polyphonicRecall=${polyphonicRecall}`] = {
					recall: ids(await memory.beam.recallEnhanced("recent quartz rollout note", 20, options)),
					// The second call is served from the query cache.
					recallAgain: ids(await memory.beam.recallEnhanced("recent quartz rollout note", 20, options)),
					getContext: ids(memory.getContext(20)),
					factRecall: ids(factRecall(memory.beam, "quartz rollout uses", 20)),
				};
			} finally {
				memory.close();
			}
		}
		return seen;
	}

	function everyReader(visible: string[]) {
		const readers = { recall: visible, recallAgain: visible, getContext: visible, factRecall: visible };
		return { "polyphonicRecall=false": readers, "polyphonicRecall=true": readers };
	}

	it("every reader, polyphonic recall and getContext included, hides an older client's expired or unparseable expiry", async () => {
		const ago = new Date(Date.now() - 30 * 60_000);
		const seen = await readersOverOldWriterRows([
			["live", null],
			["past-plus2", spellAtOffset(ago, 120)],
			["past-basic", spellAtOffset(ago, -120, true)],
			["invalid-canonical", "9999-99-99T00:00:00.000Z"],
			["empty", ""],
		]);
		expect(seen).toEqual(everyReader(["live"]));
	});

	it("every reader shows an older client's future basic-offset and expanded-year expiry before any reopen", async () => {
		const soon = new Date(Date.now() + 30 * 60_000);
		const seen = await readersOverOldWriterRows([
			["live", null],
			["future-basic", spellAtOffset(soon, 120, true)],
			["expanded-year", "+010000-01-01T00:00:00.000Z"],
		]);
		expect(seen).toEqual(everyReader(["expanded-year", "future-basic", "live"]));
	});

	it("the migration at open rewrites a canonical-shaped invalid expiry and recovered rows with no id, any rowid", () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-expiry-"));
		dirs.push(dir);
		const dbPath = join(dir, "bank.db");
		const ago = new Date(Date.now() - 30 * 60_000);
		const old = new Database(dbPath, { create: true, readwrite: true });
		initBeam(old);
		const insertWorking = old.prepare(
			"INSERT INTO working_memory (id, content, session_id, scope, valid_until) VALUES (?, ?, 'default', 'global', ?)",
		);
		insertWorking.run(null, "recovered row", spellAtOffset(ago, 120, true));
		insertWorking.run("invalid-canonical", "invalid canonical row", "9999-99-99T00:00:00.000Z");
		insertWorking.run("expanded-year", "expanded year row", "+010000-01-01T00:00:00.000Z");
		// A rowid a JavaScript number cannot hold (2^53 + 1), so it is written as SQL text, not bound.
		old.run(
			"INSERT INTO working_memory (rowid, id, content, session_id, scope, valid_until) VALUES (9007199254740993, NULL, 'recovered row, large rowid', 'default', 'global', ?)",
			[spellAtOffset(ago, 120, true)],
		);
		old.close();

		const db = new Database(dbPath, { readwrite: true });
		try {
			initBeam(db);
			const read = (where: string) =>
				(db.query(`SELECT valid_until FROM working_memory WHERE ${where}`).get() as { valid_until: string })
					.valid_until;
			expect({
				recovered: read("id IS NULL AND content = 'recovered row'"),
				largeRowid: read("CAST(rowid AS TEXT) = '9007199254740993'"),
				invalidCanonical: read("id = 'invalid-canonical'"),
				expandedYear: read("id = 'expanded-year'"),
			}).toEqual({
				recovered: ago.toISOString(),
				largeRowid: ago.toISOString(),
				invalidCanonical: UNPARSEABLE_EXPIRY,
				// Already what normalizeExpiry stores for it: left as written.
				expandedYear: "+010000-01-01T00:00:00.000Z",
			});
		} finally {
			db.close();
		}
	}, 120_000);

	it("sleep gives a summary the expiry of its first item to expire, by instant, so recall still hides an expired note", async () => {
		const memory = openMemory();
		try {
			const ago = new Date(Date.now() - 30 * 60_000);
			const old = new Date(Date.now() - 20 * 3_600_000).toISOString();
			const insert = memory.db.prepare(
				`INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, scope, created_at, valid_until)
				 VALUES (?, ?, ?, ?, ?, 0.7, 'session', ?, ?)`,
			);
			// Each source becomes one summary: an expired note beside one that lives to year 10000,
			// which sorts first as text; and an unparseable expiry beside the same far-future one.
			const rows: [string, string, string, string][] = [
				["saffron", "Saffron note: the canary host was retired.", "notes", ago.toISOString()],
				["cobalt", "Cobalt note: the deploy host stays up.", "notes", "+010000-01-01T00:00:00.000Z"],
				["garnet", "Garnet note: the mirror host was retired.", "logs", ""],
				["topaz", "Topaz note: the build host stays up.", "logs", "+010000-01-01T00:00:00.000Z"],
			];
			for (const [id, content, source, validUntil] of rows)
				insert.run(id, content, source, old, memory.beam.sessionId, old, validUntil);
			const shows = async (word: string) =>
				(await memory.recall(word, 20)).some(row => String(row.content).toLowerCase().includes(word));
			expect({ saffron: await shows("saffron"), garnet: await shows("garnet") }).toEqual({
				saffron: false,
				garnet: false,
			});

			expect(sleep(memory.beam, false).status).toBe("consolidated");
			const summaries = memory.db
				.query("SELECT valid_until FROM episodic_memory WHERE source = 'sleep_consolidation' ORDER BY valid_until")
				.all() as { valid_until: string }[];
			expect({
				saffron: await shows("saffron"),
				garnet: await shows("garnet"),
				summaryExpiries: summaries.map(row => row.valid_until),
			}).toEqual({ saffron: false, garnet: false, summaryExpiries: [UNPARSEABLE_EXPIRY, ago.toISOString()] });
		} finally {
			memory.close();
		}
	});

	it("a graph and a polyphonic engine on a caller's own connection apply the expiry rule", () => {
		const dir = mkdtempSync(join(tmpdir(), "mnemopi-expiry-"));
		dirs.push(dir);
		const dbPath = join(dir, "bank.db");
		const ago = new Date(Date.now() - 30 * 60_000);
		const content = "Quartz pipeline deploys the backend service nightly";
		// A bank with a live, a superseded and an expired memory, each with an embedding and a gist.
		const setup = new Database(dbPath, { create: true, readwrite: true });
		initBeam(setup);
		const insert = setup.prepare(
			"INSERT INTO working_memory (id, content, session_id, scope, timestamp, superseded_by, valid_until) VALUES (?, ?, 'default', 'global', ?, ?, ?)",
		);
		const insertEmbedding = setup.prepare(
			"INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[1,0,0]', ?)",
		);
		const rows: [string, string | null, string | null][] = [
			["live", null, null],
			["superseded", "live", null],
			["expired", null, spellAtOffset(ago, 120, true)],
		];
		const setupGraph = new EpisodicGraph({ db: setup, dbPath });
		for (const [id, supersededBy, validUntil] of rows) {
			insert.run(id, content, new Date().toISOString(), supersededBy, validUntil);
			insertEmbedding.run(id, currentEmbeddingModel());
			setupGraph.ingestMemory(content, id, { linkExisting: false });
		}
		setup.close();

		// Each reads through its own fresh connection: no openDatabase, no initBeam, and nothing
		// else registers the expiry functions on it.
		const graphDb = new Database(dbPath, { readwrite: true });
		const engineDb = new Database(dbPath, { readwrite: true });
		const otherGraph = new EpisodicGraph({ dbPath: ":memory:" });
		try {
			const linked = new EpisodicGraph({ db: graphDb, dbPath })
				.ingestMemory(content, "new-memory", { linkExisting: true })
				.edges.filter(edge => edge.edgeType === "related_to")
				.map(edge => edge.target);
			const engine = new PolyphonicRecallEngine({ db: engineDb, dbPath, graph: otherGraph });
			const vector = engine.vectorVoice([1, 0, 0]).map(result => result.memoryId);
			const temporal = engine.temporalVoice("recent quartz pipeline").map(result => result.memoryId);
			expect({ linked, vector, temporal }).toEqual({ linked: ["live"], vector: ["live"], temporal: ["live"] });
		} finally {
			otherGraph.close();
			engineDb.close();
			graphDb.close();
		}
	}, 120_000);
});
