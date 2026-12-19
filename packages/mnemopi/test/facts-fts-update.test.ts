import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initBeam, makeFactsUpdateTrigger } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import { closeQuietly, openDatabase } from "@oh-my-pi/pi-mnemopi/db";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function bankPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "mnemopi-facts-fts-"));
	dirs.push(dir);
	return join(dir, "mnemopi.db");
}

function storeFact(db: Database, factId: string, object: string): number {
	db.prepare(
		"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES (?, 'session-a', 'service', 'uses', ?)",
	).run(factId, object);
	return db.query<{ rowid: number }, [string]>("SELECT rowid FROM facts WHERE fact_id = ?").get(factId)?.rowid ?? -1;
}

/** The text update that `shmr`'s belief revision runs. */
function reviseObject(db: Database, factId: string, object: string): void {
	db.run("UPDATE facts SET object = ? WHERE fact_id = ?", [object, factId]);
}

function matches(db: Database, word: string): number[] {
	return db
		.query<{ rowid: number }, [string]>("SELECT rowid FROM fts_facts WHERE fts_facts MATCH ?")
		.all(`"${word}"`)
		.map(row => row.rowid);
}

function expectInStep(db: Database, rowid: number): void {
	expect(() => db.run("INSERT INTO fts_facts(fts_facts, rank) VALUES ('integrity-check', 1)")).not.toThrow();
	expect(matches(db, "amber")).toEqual([]);
	expect(matches(db, "violet")).toEqual([rowid]);
}

function hasUpdateTrigger(db: Database): boolean {
	return db.query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'facts_au'").get() !== null;
}

function trigramIntegrityCheck(db: Database): void {
	db.run("INSERT INTO fts_facts_trigram(fts_facts_trigram, rank) VALUES ('integrity-check', 1)");
}

/**
 * A bank as the releases before the update trigger left it: the trigger gone, `fts_facts` stale after an update, and
 * both full-text indexes holding the postings of a row a fact stored again with `INSERT OR REPLACE` replaced.
 */
function staleBank(path: string): number {
	const db = openDatabase(path);
	try {
		initBeam(db);
		db.run("DROP TRIGGER IF EXISTS facts_au");
		const rowid = storeFact(db, "fact-1", "amber lantern");
		reviseObject(db, "fact-1", "violet kettle");
		expect(matches(db, "amber")).toEqual([rowid]);
		storeFact(db, "fact-2", "copper bell");
		db.run(
			"INSERT OR REPLACE INTO facts (fact_id, session_id, subject, predicate, object) VALUES ('fact-2', 'session-a', 'service', 'uses', 'copper whistle')",
		);
		expect(() => trigramIntegrityCheck(db)).toThrow();
		return rowid;
	} finally {
		closeQuietly(db);
	}
}

describe("fts_facts after an update of a fact's text", () => {
	// If this regresses, a full-text search of facts finds a revised fact by the word it no longer
	// holds, and a later delete gives FTS5 the new text, which damages the index.
	it("finds the fact by its new text only", () => {
		const db = openDatabase(":memory:");
		try {
			initBeam(db);
			const rowid = storeFact(db, "fact-1", "amber lantern");
			reviseObject(db, "fact-1", "violet kettle");
			expectInStep(db, rowid);
		} finally {
			closeQuietly(db);
		}
	});

	// If this regresses, a bank that updates already left stale stays stale, the new trigger's first
	// delete hands FTS5 text the index never held, or the trigram index keeps replaced rows' postings.
	it("rebuilds the full-text indexes of a bank made stale before the trigger existed", () => {
		const path = bankPath();
		const rowid = staleBank(path);
		const db = openDatabase(path);
		try {
			initBeam(db);
			expectInStep(db, rowid);
			expect(() => trigramIntegrityCheck(db)).not.toThrow();
			reviseObject(db, "fact-1", "amber lantern");
			reviseObject(db, "fact-1", "violet kettle");
			expectInStep(db, rowid);
		} finally {
			closeQuietly(db);
		}
	});

	// If this regresses, the first open after the upgrade waits on another process's write for the
	// trigger and its rebuild, past its busy timeout, or the trigger is never made. The step is called
	// alone: `initBeam` itself still writes on every open (it replaces `wm_ai` and `wm_au`).
	it("makes the trigger without waiting for another process's write lock, and once the lock is free", () => {
		const path = bankPath();
		const rowid = staleBank(path);
		const db = openDatabase(path);
		try {
			const writer = new Database(path);
			writer.run("BEGIN IMMEDIATE");
			try {
				const started = performance.now();
				makeFactsUpdateTrigger(db);
				expect(performance.now() - started).toBeLessThan(1_000);
				expect(hasUpdateTrigger(db)).toBe(false);
			} finally {
				writer.run("ROLLBACK");
				writer.close();
			}
			makeFactsUpdateTrigger(db);
			expect(hasUpdateTrigger(db)).toBe(true);
			expectInStep(db, rowid);
			expect(() => trigramIntegrityCheck(db)).not.toThrow();
		} finally {
			closeQuietly(db);
		}
	});

	// If this regresses, a store whose rebuild fails (here: the disk is full) no longer opens, on
	// this open or any later one.
	it("leaves a store whose rebuild fails as it was, and a later open makes the trigger", () => {
		const path = bankPath();
		const rowid = staleBank(path);
		const db = openDatabase(path);
		try {
			// Rows the index lacks, so its rebuild needs pages the file does not have yet.
			db.run("DROP TRIGGER facts_ai");
			db.transaction(() => {
				for (let i = 0; i < 2_000; i++) storeFact(db, `unindexed-${i}`, `pewter compass ${i}`);
			})();
			db.run(`CREATE TRIGGER facts_ai AFTER INSERT ON facts BEGIN
				INSERT INTO fts_facts(rowid, subject, predicate, object) VALUES (new.rowid, new.subject, new.predicate, new.object);
			END`);
			const { page_count } = db.query<{ page_count: number }, []>("PRAGMA page_count").get() ?? { page_count: 0 };
			db.run(`PRAGMA max_page_count = ${page_count}`);
			expect(() => makeFactsUpdateTrigger(db)).not.toThrow();
			expect(hasUpdateTrigger(db)).toBe(false);
			expect(matches(db, "amber")).toEqual([rowid]);

			db.run("PRAGMA max_page_count = 1073741823");
			makeFactsUpdateTrigger(db);
			expect(hasUpdateTrigger(db)).toBe(true);
			expectInStep(db, rowid);
		} finally {
			closeQuietly(db);
		}
	});
});
