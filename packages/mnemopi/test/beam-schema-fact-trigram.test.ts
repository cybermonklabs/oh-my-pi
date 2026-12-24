import { expect, it, spyOn } from "bun:test";
import type { Database } from "bun:sqlite";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam/schema";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

/** The fact trigram index's table, shadow tables and triggers in `db`, by name. */
function trigramObjects(db: Database): string[] {
	return db
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE instr(name, 'facts_trigram') > 0 ORDER BY name",
		)
		.all()
		.map(row => row.name);
}

/** Leaves the bank at `dbPath` as a release before the fact trigram index wrote it, holding one fact. */
function writeBankWithoutTrigramIndex(dbPath: string): void {
	using db = openDatabase(dbPath);
	initBeam(db);
	for (const statement of [
		"DROP TRIGGER facts_trigram_ai",
		"DROP TRIGGER facts_trigram_ad",
		"DROP TRIGGER facts_trigram_au",
		"DROP TABLE fts_facts_trigram",
	]) {
		db.run(statement);
	}
	db.run(
		"INSERT INTO facts (fact_id, session_id, subject, predicate, object) VALUES ('fact-rollout', 'session-a', 'team', 'runs', 'weekly rollouts')",
	);
}

/** Makes `db.run` throw `error` for the statement holding `sql`; every other statement runs. */
function failStatement(db: Database, sql: string, error: Error) {
	const run = db.run.bind(db);
	return spyOn(db, "run").mockImplementation(((...args: Parameters<typeof run>) => {
		if (args[0].includes(sql)) throw error;
		return run(...args);
	}) as typeof db.run);
}

// If this regresses, a bank initialized inside its caller's transaction keeps, once the caller commits,
// a trigram index the failed step left unfilled; later opens take it as built, so fact recall's
// substring fallback misses every fact stored before it.
it("leaves no part of a failed fact trigram index in the caller's committed transaction", () => {
	using dir = TempDir.createSync();
	const dbPath = dir.join("mnemopi.db");
	writeBankWithoutTrigramIndex(dbPath);
	const full = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
	{
		using db = openDatabase(dbPath);
		const run = failStatement(db, "INSERT INTO fts_facts_trigram(fts_facts_trigram) VALUES ('rebuild')", full);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		db.run("BEGIN");
		let thrown: unknown;
		let warnings: number;
		try {
			initBeam(db);
		} catch (error) {
			thrown = error;
		} finally {
			warnings = warn.mock.calls.length;
			warn.mockRestore();
		}
		run.mockRestore();
		db.run("COMMIT");

		expect(trigramObjects(db)).toEqual([]);
		// The index is optional: the failed step is logged and the bank opens without it.
		expect(thrown).toBeUndefined();
		expect(warnings).toBe(1);
	}

	using reopened = openDatabase(dbPath);
	initBeam(reopened);

	expect(trigramObjects(reopened)).toEqual(
		expect.arrayContaining(["facts_trigram_ad", "facts_trigram_ai", "facts_trigram_au", "fts_facts_trigram"]),
	);
	expect(
		reopened.query("SELECT rowid FROM fts_facts_trigram WHERE fts_facts_trigram MATCH ?").all('"rollout"'),
	).toHaveLength(1);
});

// If this regresses, a SQLite built without the trigram tokenizer can no longer open a bank.
it("opens a bank without the fact trigram index where SQLite lacks the trigram tokenizer", () => {
	using dir = TempDir.createSync();
	const dbPath = dir.join("mnemopi.db");
	writeBankWithoutTrigramIndex(dbPath);
	using db = openDatabase(dbPath);
	const missing = Object.assign(new Error("no such tokenizer: trigram"), { code: "SQLITE_ERROR" });
	const run = failStatement(db, "CREATE VIRTUAL TABLE fts_facts_trigram", missing);
	try {
		initBeam(db);
	} finally {
		run.mockRestore();
	}

	expect(trigramObjects(db)).toEqual([]);
});
