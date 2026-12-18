import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consolidateToEpisodic } from "@oh-my-pi/pi-mnemopi/core/beam/consolidate";
import { factRecall } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { normalizeExpiry, UNPARSEABLE_EXPIRY } from "@oh-my-pi/pi-mnemopi/util/datetime";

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
		expect(normalizeExpiry("")).toBe(UNPARSEABLE_EXPIRY);
		expect(normalizeExpiry("0000-nope")).toBe(UNPARSEABLE_EXPIRY);
		expect(normalizeExpiry("someday")).toBe(UNPARSEABLE_EXPIRY);
		expect(normalizeExpiry(null)).toBeNull();
		expect(normalizeExpiry(undefined)).toBeNull();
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
				(memory.db.query("SELECT valid_until FROM working_memory WHERE id = ?").get(id) as { valid_until: string | null })
					.valid_until;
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
				(memory.db.query("SELECT id, valid_until FROM working_memory").all() as { id: string; valid_until: string }[]).map(
					row => [row.id, row.valid_until],
				),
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
	}, 30_000);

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
});
