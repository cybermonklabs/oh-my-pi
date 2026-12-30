import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
<<<<<<< HEAD
import { deleteHistoryRowsForSessions } from "@oh-my-pi/pi-coding-agent/session/session-db-purge";
import { TempDir } from "@oh-my-pi/pi-utils";
||||||| 571236a1085b
import { TempDir } from "@oh-my-pi/pi-utils";
=======
import { logger, TempDir } from "@oh-my-pi/pi-utils";
>>>>>>> 899836acd5f0
import { readTableSql } from "./helpers/sqlite-inspect";

const LEGACY_TIMESTAMP = 1_700_000_000;

let tempDir: TempDir | null = null;

beforeEach(() => {
	HistoryStorage.close();
});

afterEach(async () => {
	HistoryStorage.close();
	if (tempDir) {
		await Bun.sleep(0);
		await tempDir.remove().catch(() => {});
		tempDir = null;
	}
});

it("migrates legacy history schema away from unixepoch defaults", async () => {
	tempDir = TempDir.createSync("omp-history-storage-legacy-");
	const dbPath = tempDir.join("history.db");
	const legacyDb = new Database(dbPath);
	legacyDb.exec(`
		CREATE TABLE history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			prompt TEXT NOT NULL,
			created_at INTEGER NOT NULL DEFAULT (unixepoch()),
			cwd TEXT
		);
	`);
	legacyDb
		.prepare("INSERT INTO history (prompt, created_at, cwd) VALUES (?, ?, ?)")
		.run("legacy prompt", LEGACY_TIMESTAMP, "/tmp/legacy");
	legacyDb.close();

	const storage = HistoryStorage.open(dbPath);
	await storage.add("new prompt", "/tmp/new");

	const db = new Database(dbPath, { readonly: true });
	try {
		const prompts = db.prepare("SELECT prompt FROM history ORDER BY id ASC").all() as Array<{ prompt: string }>;
		expect(prompts).toEqual([{ prompt: "legacy prompt" }, { prompt: "new prompt" }]);
		expect(readTableSql(dbPath, "history")).not.toContain("unixepoch(");
		expect(readTableSql(dbPath, "history")).toContain("strftime('%s','now')");
		const indexRow = db
			.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = 'idx_history_created_at'")
			.get() as { present?: number } | undefined;
		expect(indexRow?.present).toBe(1);
		const ftsRow = db
			.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'history_fts'")
			.get() as { present?: number } | undefined;
		expect(ftsRow?.present).toBe(1);
	} finally {
		db.close();
	}
});
it("collapses duplicate prompts and keeps the latest project metadata", async () => {
	tempDir = TempDir.createSync("omp-history-storage-deduplicate-");
	const dbPath = tempDir.join("history.db");
	const legacyDb = new Database(dbPath);
	legacyDb.exec(`
		CREATE TABLE history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			prompt TEXT NOT NULL,
			created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
			cwd TEXT,
			session_id TEXT
		);
	`);
	const insert = legacyDb.prepare("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES (?, ?, ?, ?)");
	insert.run("shared prompt", 1, "/projects/first", "first-session");
	insert.run("shared prompt", 2, "/projects/second", "second-session");
	legacyDb.close();

	const storage = HistoryStorage.open(dbPath);
	expect(storage.getRecent(10)).toEqual([
		{
			id: 2,
			prompt: "shared prompt",
			created_at: 2,
			cwd: "/projects/second",
			sessionId: "second-session",
			useCount: 2,
		},
	]);

	await storage.add("shared prompt", "/projects/latest", "latest-session");

	const [latest] = storage.getRecent(10);
	expect(storage.getRecent(10)).toHaveLength(1);
	expect(latest?.cwd).toBe("/projects/latest");
	expect(latest?.sessionId).toBe("latest-session");
	expect(latest?.created_at).toBeGreaterThan(2);
	expect(latest?.useCount).toBe(3);
	expect(storage.search("shared", 10).map(entry => entry.sessionId)).toEqual(["latest-session"]);

	const verify = new Database(dbPath);
	try {
		expect(() => verify.prepare("INSERT INTO history (prompt) VALUES (?)").run("shared prompt")).toThrow();
	} finally {
		verify.close();
	}
});
it("adds use_count to a rebuilt store in place, without another rebuild", async () => {
	tempDir = TempDir.createSync("omp-history-storage-use-count-");
	const dbPath = tempDir.join("history.db");
	const v1Db = new Database(dbPath);
	v1Db.exec(`
		CREATE TABLE history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			prompt TEXT NOT NULL UNIQUE,
			created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
			cwd TEXT,
			session_id TEXT
		);
		PRAGMA user_version = 1;
	`);
	v1Db
		.prepare("INSERT INTO history (id, prompt, created_at, cwd, session_id) VALUES (?, ?, ?, ?, ?)")
		.run(7, "counted prompt", LEGACY_TIMESTAMP, "/tmp/v1", "v1-session");
	v1Db.close();

	const storage = HistoryStorage.open(dbPath);
	expect(storage.getRecent(10)).toEqual([
		{
			id: 7,
			prompt: "counted prompt",
			created_at: LEGACY_TIMESTAMP,
			cwd: "/tmp/v1",
			sessionId: "v1-session",
			useCount: 1,
		},
	]);
	await storage.add("counted prompt", "/tmp/again", "again-session");
	expect(storage.getRecent(10).map(entry => [entry.id, entry.useCount])).toEqual([[7, 2]]);
	HistoryStorage.close();

	const verify = new Database(dbPath);
	try {
		expect(verify.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(1);
	} finally {
		verify.close();
	}
});

/** A store as the release before the trigram index wrote it, holding `prompts` as `[prompt, cwd]`, a second apart. */
function makeStoreBeforeTrigram(dbPath: string, prompts: Array<[string, string]>): void {
	const previous = new Database(dbPath);
	previous.exec(`
		PRAGMA journal_mode = WAL;
		CREATE TABLE history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			prompt TEXT NOT NULL UNIQUE,
			created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
			cwd TEXT,
			session_id TEXT,
			use_count INTEGER NOT NULL DEFAULT 1
		);
		CREATE INDEX idx_history_created_at ON history(created_at DESC);
		CREATE VIRTUAL TABLE history_fts USING fts5(prompt, content='history', content_rowid='id');
		CREATE TRIGGER history_ai AFTER INSERT ON history BEGIN
			INSERT INTO history_fts(rowid, prompt) VALUES (new.id, new.prompt);
		END;
		CREATE TRIGGER history_ad AFTER DELETE ON history BEGIN
			INSERT INTO history_fts(history_fts, rowid, prompt) VALUES ('delete', old.id, old.prompt);
		END;
		PRAGMA user_version = 1;
	`);
	const insert = previous.prepare("INSERT INTO history (prompt, created_at, cwd) VALUES (?, ?, ?)");
	previous.transaction(() => {
		for (const [index, [prompt, cwd]] of prompts.entries()) insert.run(prompt, LEGACY_TIMESTAMP + index, cwd);
	})();
	insert.finalize();
	previous.close();
}

/** Throws unless the trigram index holds exactly the stored rows, each once. */
function checkTrigramIndex(dbPath: string): void {
	const checker = new Database(dbPath);
	try {
		checker.run("INSERT INTO history_trigram(history_trigram, rank) VALUES('integrity-check', 1)");
	} finally {
		checker.close();
	}
}

/** The prompts `search` returns, and whether a statement it prepared reads the trigram index. */
function searchReadingTrigram(search: () => Array<{ prompt: string }>): { prompts: string[]; trigram: boolean } {
	const prepare = spyOn(Database.prototype, "prepare");
	try {
		const prompts = search().map(entry => entry.prompt);
		return { prompts, trigram: prepare.mock.calls.some(call => String(call[0]).includes("history_trigram MATCH")) };
	} finally {
		prepare.mockRestore();
	}
}

// If this regresses, the first open after the upgrade indexes every stored prompt before it returns (about a
// minute for a large history), or search results change while the index is built.
it("builds the trigram index of a store made before it in the background, with the same matches throughout", () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(dbPath, [
		["run git commit later", "/repo"],
		["unrelated text", "/repo"],
		["recommit the patch", "/other"],
	]);

	const storage = HistoryStorage.open(dbPath);
	const reader = new Database(dbPath, { readonly: true });
	try {
		expect(reader.query("SELECT next_id, end_id FROM history_trigram_build").get()).toEqual({
			next_id: 0,
			end_id: 3,
		});
		expect(searchReadingTrigram(() => storage.search("mit", 10))).toEqual({
			prompts: ["recommit the patch", "run git commit later"],
			trigram: false,
		});
		// Written during the build, so the insert trigger indexes it rather than the build. `add` queues the
		// prompt; `flush` writes it now.
		void storage.add("commit the release", "/repo");
		void storage.flush();

		storage.finishTrigramBuild();
		expect(reader.query("SELECT 1 FROM sqlite_master WHERE name = 'history_trigram_build'").get()).toBeNull();
	} finally {
		reader.close();
	}
	checkTrigramIndex(dbPath);
	expect(searchReadingTrigram(() => storage.search("mit", 10))).toEqual({
		prompts: ["commit the release", "recommit the patch", "run git commit later"],
		trigram: true,
	});
	expect(storage.search("mit", 10, { cwd: "/repo" }).map(entry => entry.prompt)).toEqual([
		"commit the release",
		"run git commit later",
	]);
});

// If this regresses, a build an exit cut short starts over or indexes some rows twice.
it("resumes a trigram index build where an earlier process stopped it", () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-resume-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(
		dbPath,
		Array.from({ length: 5 }, (_, i): [string, string] => [`deploy step ${i}`, "/repo"]),
	);
	HistoryStorage.open(dbPath);
	HistoryStorage.close();
	// An earlier process indexed the first two rows of the range, then exited.
	const earlier = new Database(dbPath);
	earlier.run("INSERT INTO history_trigram(rowid, prompt) SELECT id, prompt FROM history WHERE id <= 2");
	earlier.run("UPDATE history_trigram_build SET next_id = 2");
	earlier.close();

	const storage = HistoryStorage.open(dbPath);
	storage.finishTrigramBuild();

	checkTrigramIndex(dbPath);
	expect(searchReadingTrigram(() => storage.search("ploy", 10))).toEqual({
		prompts: ["deploy step 4", "deploy step 3", "deploy step 2", "deploy step 1", "deploy step 0"],
		trigram: true,
	});
});

// If this regresses, a row the salvage of a damaged store kept with an id of 0 or below is never indexed, and drops
// out of search once the build completes.
it("indexes stored rows with an id of 0 or below in the trigram build", () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-low-id-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(dbPath, [
		["deploy step 1", "/repo"],
		["deploy step 2", "/repo"],
	]);
	const salvaged = new Database(dbPath);
	salvaged.run(
		"INSERT INTO history (id, prompt, created_at, cwd) VALUES (0, 'deploy step 0', ?1, '/repo'), (-3, 'deploy step minus 3', ?2, '/repo')",
		[LEGACY_TIMESTAMP - 1, LEGACY_TIMESTAMP - 2],
	);
	salvaged.close();

	const storage = HistoryStorage.open(dbPath);
	storage.finishTrigramBuild();

	checkTrigramIndex(dbPath);
	expect(searchReadingTrigram(() => storage.search("ploy", 10))).toEqual({
		prompts: ["deploy step 2", "deploy step 1", "deploy step 0", "deploy step minus 3"],
		trigram: true,
	});
});

// If this regresses, a process whose build another process finished first logs a failed build.
it("ends its trigram build quietly when another process finished the build first", () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-finished-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(
		dbPath,
		Array.from({ length: 5 }, (_, i): [string, string] => [`deploy step ${i}`, "/repo"]),
	);
	const storage = HistoryStorage.open(dbPath);
	const other = new Database(dbPath);
	other.exec(`
		INSERT INTO history_trigram(rowid, prompt) SELECT id, prompt FROM history
		WHERE id > (SELECT next_id FROM history_trigram_build) AND id <= (SELECT end_id FROM history_trigram_build);
		DROP TRIGGER history_trigram_ai;
		CREATE TRIGGER history_trigram_ai AFTER INSERT ON history BEGIN
			INSERT INTO history_trigram(rowid, prompt) VALUES (new.id, new.prompt);
		END;
		DROP TABLE history_trigram_build;
	`);
	other.close();

	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	try {
		storage.finishTrigramBuild();
		expect(warn).not.toHaveBeenCalled();
	} finally {
		warn.mockRestore();
	}
	checkTrigramIndex(dbPath);
	expect(searchReadingTrigram(() => storage.search("ploy", 10))).toEqual({
		prompts: ["deploy step 4", "deploy step 3", "deploy step 2", "deploy step 1", "deploy step 0"],
		trigram: true,
	});
});

// If this regresses, a background build step that meets another writer's lock blocks the event loop for the
// connection's whole busy timeout. SQLite's busy handler waits on the real clock, so the probe does too.
it("runs a 10 ms timer on time while another connection holds the write lock during the trigram build", async () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-busy-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(
		dbPath,
		Array.from({ length: 20 }, (_, i): [string, string] => [`deploy step ${i}`, "/repo"]),
	);
	const storage = HistoryStorage.open(dbPath);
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
	storage.finishTrigramBuild();
	checkTrigramIndex(dbPath);
});

/** Whether the store at `dbPath` holds every index and table the open adds to speed reads. */
function readIndexesMade(dbPath: string): boolean {
	const reader = new Database(dbPath, { readonly: true });
	try {
		const names = new Set(
			(reader.query("SELECT name FROM sqlite_master").all() as Array<{ name: string }>).map(row => row.name),
		);
		return ["idx_history_cwd_created_at", "idx_history_session_created_at", "history_trigram"].every(name =>
			names.has(name),
		);
	} finally {
		reader.close();
	}
}

// If this regresses, a history file made by the release before that this process cannot write fails to open over
// the indexes the open adds, where the release before opens it and reads its prompts.
it.skipIf(process.getuid?.() === 0)(
	"opens a read-only store made by the release before and reads its prompts without the indexes",
	() => {
		tempDir = TempDir.createSync("@omp-history-storage-read-only-");
		const dbPath = tempDir.join("history.db");
		makeStoreBeforeTrigram(dbPath, [
			["run git commit later", "/repo"],
			["recommit the patch", "/other"],
		]);
		fs.chmodSync(dbPath, 0o444);
		const storage = HistoryStorage.open(dbPath);
		try {
			expect(storage.getRecent(10, { cwd: "/repo" }).map(entry => entry.prompt)).toEqual(["run git commit later"]);
			expect(storage.search("mit", 10).map(entry => entry.prompt)).toEqual([
				"recommit the patch",
				"run git commit later",
			]);
			expect(readIndexesMade(dbPath)).toBe(false);
		} finally {
			// The release before cannot checkpoint a read-only file on close either; this test is about the open.
			try {
				HistoryStorage.close();
			} catch {}
		}
	},
);

// If this regresses, the first open after the upgrade waits for another process's write lock to make the indexes
// it adds, and fails once that process holds it past the busy timeout, where the release before opens at once.
it("opens a store made by the release before at once while another connection holds the write lock", () => {
	tempDir = TempDir.createSync("@omp-history-storage-first-open-locked-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(dbPath, [
		["run git commit later", "/repo"],
		["recommit the patch", "/other"],
	]);
	const writer = new Database(dbPath);
	writer.exec("BEGIN IMMEDIATE");
	let storage: HistoryStorage;
	let openMs: number;
	try {
		const started = performance.now();
		storage = HistoryStorage.open(dbPath);
		openMs = performance.now() - started;
		expect(storage.getRecent(10, { cwd: "/repo" }).map(entry => entry.prompt)).toEqual(["run git commit later"]);
		expect(storage.search("mit", 10).map(entry => entry.prompt)).toEqual([
			"recommit the patch",
			"run git commit later",
		]);
	} finally {
		writer.exec("ROLLBACK");
		writer.close();
	}
	expect(openMs).toBeLessThan(500);
	expect(readIndexesMade(dbPath)).toBe(false);

	storage.add("commit the release", "/repo");
	HistoryStorage.close();
	const reopened = HistoryStorage.open(dbPath);
	reopened.finishTrigramBuild();
	expect(readIndexesMade(dbPath)).toBe(true);
	checkTrigramIndex(dbPath);
	expect(reopened.getRecent(10, { cwd: "/repo" }).map(entry => entry.prompt)).toEqual([
		"commit the release",
		"run git commit later",
	]);
});

// If this regresses, two headless sessions that start at once after the upgrade race to make the store's new indexes,
// and the one that waits past its 1 s busy timeout fails to open and saves no prompt.
it("lets two processes open a store made by the release before at once and both save their prompts", async () => {
	tempDir = TempDir.createSync("@omp-history-storage-first-open-two-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(dbPath, [["run git commit later", "/repo"]]);
	const script = tempDir.join("session.ts");
	const modulePath = path.join(import.meta.dir, "../src/session/history-storage.ts");
	fs.writeFileSync(
		script,
		`import { HistoryStorage } from ${JSON.stringify(modulePath)};
const [dbPath, label] = process.argv.slice(2);
HistoryStorage.open(dbPath);
console.log("opened");
for await (const _line of console) break;
await HistoryStorage.open(dbPath).add(\`saved by \${label}\`, "/repo");
HistoryStorage.close();
console.log("saved");
`,
	);
	// Another process holds the write lock past both sessions' busy timeouts while they open, as a session making
	// the indexes of a large store does.
	const writer = new Database(dbPath);
	writer.exec("BEGIN IMMEDIATE");
	const sessions = ["a", "b"].map(label =>
		Bun.spawn([process.execPath, script, dbPath, label], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }),
	);
	const outputs = sessions.map(session => session.stdout.getReader());
	const decoder = new TextDecoder();
	const nextLine = async (reader: (typeof outputs)[number]): Promise<string> => {
		const read = await reader.read();
		return read.done ? "" : decoder.decode(read.value).trim();
	};
	let opened: string[];
	try {
		opened = await Promise.all(outputs.map(nextLine));
	} finally {
		writer.exec("ROLLBACK");
		writer.close();
	}
	for (const session of sessions) {
		session.stdin.write("go\n");
		session.stdin.end();
	}
	const saved = await Promise.all(outputs.map(nextLine));
	const exits = await Promise.all(sessions.map(session => session.exited));

	expect({ opened, saved, exits }).toEqual({ opened: ["opened", "opened"], saved: ["saved", "saved"], exits: [0, 0] });
	const storage = HistoryStorage.open(dbPath);
	storage.finishTrigramBuild();
	checkTrigramIndex(dbPath);
	expect(
		storage
			.getRecent(10, { cwd: "/repo" })
			.map(entry => entry.prompt)
			.sort(),
	).toEqual(["run git commit later", "saved by a", "saved by b"]);
});

// If this regresses, a row whose id is past 2^53 is read back rounded in the trigram build, left out of the index,
// and missing from search once the build completes.
it("indexes a stored row whose id is past 2^53 in the trigram build", () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-big-id-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(dbPath, [["deploy step 1", "/repo"]]);
	const previous = new Database(dbPath);
	previous.run(
		"INSERT INTO history (id, prompt, created_at, cwd) VALUES (9007199254740993, 'deploy step big', ?, '/repo')",
		[LEGACY_TIMESTAMP + 10],
	);
	previous.close();

	const storage = HistoryStorage.open(dbPath);
	storage.finishTrigramBuild();

	checkTrigramIndex(dbPath);
	expect(searchReadingTrigram(() => storage.search("ploy", 10))).toEqual({
		prompts: ["deploy step big", "deploy step 1"],
		trigram: true,
	});
});

// If this regresses, a build step takes its rows in the wrong order and indexes far more than one step's rows,
// holding the write lock that much longer.
it("indexes at most one step's rows, in id order, in each trigram build step", async () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-step-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(
		dbPath,
		Array.from({ length: 1_200 }, (_, i): [string, string] => [`p${i}`, "/repo"]),
	);
	const storage = HistoryStorage.open(dbPath);
	// The build's first step was scheduled at the open, so it runs before this timer.
	await new Promise(resolve => setTimeout(resolve, 0));
	const reader = new Database(dbPath, { readonly: true });
	try {
		expect(reader.query("SELECT next_id FROM history_trigram_build").get()).toEqual({ next_id: 256 });
	} finally {
		reader.close();
	}
	storage.finishTrigramBuild();
	checkTrigramIndex(dbPath);
});

/** The id of the stored prompt `prompt` in `storage`. */
function storedId(storage: HistoryStorage, prompt: string): number {
	const entry = storage.getRecent(1000).find(candidate => candidate.prompt === prompt);
	if (!entry) throw new Error(`no stored prompt ${prompt}`);
	return entry.id;
}

// If this regresses, deleting a prompt while the trigram index is built corrupts the index: a prompt the build has
// not reached yet is removed from an index that never held it, or one the insert trigger indexed stays in it.
it("keeps the trigram index exact when prompts are deleted during and after its build", () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-delete-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(dbPath, [
		["deploy step 0", "/repo"],
		["deploy step 1", "/repo"],
		["deploy step 2", "/repo"],
	]);
	const storage = HistoryStorage.open(dbPath);
	void storage.add("deploy step 3", "/repo");
	void storage.flush();

	// Step 3 was indexed by the insert trigger; step 0 is in the range the build has not reached.
	storage.delete(storedId(storage, "deploy step 3"));
	storage.delete(storedId(storage, "deploy step 0"));
	storage.finishTrigramBuild();
	checkTrigramIndex(dbPath);

	storage.delete(storedId(storage, "deploy step 1"));
	checkTrigramIndex(dbPath);
	expect(searchReadingTrigram(() => storage.search("ploy", 10))).toEqual({
		prompts: ["deploy step 2"],
		trigram: true,
	});
});

/** Gives the store at `dbPath` a built trigram index with no delete trigger, as a writer that never deletes does. */
function addTrigramWithoutDeleteTrigger(dbPath: string): void {
	const writer = new Database(dbPath);
	writer.exec(`
		BEGIN;
		CREATE VIRTUAL TABLE history_trigram USING fts5(prompt, content='history', content_rowid='id', tokenize='trigram', detail='none');
		CREATE TRIGGER history_trigram_ai AFTER INSERT ON history BEGIN
			INSERT INTO history_trigram(rowid, prompt) VALUES (new.id, new.prompt);
		END;
		INSERT INTO history_trigram(history_trigram) VALUES('rebuild');
		COMMIT;
	`);
	writer.close();
}

/** Whether the store at `dbPath` holds the trigram index's delete trigger. */
function hasTrigramDeleteTrigger(dbPath: string): boolean {
	const reader = new Database(dbPath, { readonly: true });
	try {
		return (
			reader.query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'history_trigram_ad'").get() !==
			null
		);
	} finally {
		reader.close();
	}
}

/** Deletes `prompt` through a connection of its own, as another process does: only the store's triggers see it. */
function deleteAsAnotherProcess(dbPath: string, prompt: string): void {
	const other = new Database(dbPath);
	other.run("DELETE FROM history WHERE prompt = ?", [prompt]);
	other.close();
}

// If this regresses, search reads a trigram index another writer made without a delete trigger, which another
// process's delete leaves holding the deleted prompt, or this store keeps that index once it could replace it.
it("does not read a trigram index made without a delete trigger and replaces it at a write after a locked open", () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-untrusted-locked-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(dbPath, [
		["deploy step 0", "/repo"],
		["deploy step 1", "/repo"],
	]);
	addTrigramWithoutDeleteTrigger(dbPath);
	const writer = new Database(dbPath);
	writer.exec("BEGIN IMMEDIATE");
	let storage: HistoryStorage;
	try {
		storage = HistoryStorage.open(dbPath);
	} finally {
		writer.exec("ROLLBACK");
		writer.close();
	}
	// The open found the lock held, so the index is still the other writer's.
	expect(hasTrigramDeleteTrigger(dbPath)).toBe(false);
	deleteAsAnotherProcess(dbPath, "deploy step 0");
	expect(searchReadingTrigram(() => storage.search("ploy", 10))).toEqual({
		prompts: ["deploy step 1"],
		trigram: false,
	});

	void storage.add("deploy step 2", "/repo");
	void storage.flush();
	expect(committedTrigramState(dbPath)).toEqual({ indexed: 0, pending: true });
	storage.finishTrigramBuild();

	checkTrigramIndex(dbPath);
	expect(searchReadingTrigram(() => storage.search("ploy", 10))).toEqual({
		prompts: ["deploy step 2", "deploy step 1"],
		trigram: true,
	});
});

// If this regresses, the first open after the upgrade keeps a trigram index another writer made without a delete
// trigger, which still holds the prompts other processes deleted.
it("replaces at open a trigram index made without a delete trigger with one that matches the stored prompts", () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-untrusted-open-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(dbPath, [
		["deploy step 0", "/repo"],
		["deploy step 1", "/repo"],
	]);
	addTrigramWithoutDeleteTrigger(dbPath);
	deleteAsAnotherProcess(dbPath, "deploy step 0");

	const storage = HistoryStorage.open(dbPath);
	expect(committedTrigramState(dbPath)).toEqual({ indexed: 0, pending: true });
	storage.finishTrigramBuild();

	checkTrigramIndex(dbPath);
	expect(searchReadingTrigram(() => storage.search("ploy", 10))).toEqual({
		prompts: ["deploy step 1"],
		trigram: true,
	});
});

/** The trigram index's size and whether its build is pending, as a connection other than the writer's sees them. */
function committedTrigramState(dbPath: string): { indexed: number; pending: boolean } {
	const reader = new Database(dbPath, { readonly: true });
	try {
		const { indexed } = reader.query("SELECT count(*) AS indexed FROM history_trigram_docsize").get() as {
			indexed: number;
		};
		const pending = reader.query("SELECT 1 FROM sqlite_master WHERE name = 'history_trigram_build'").get() !== null;
		return { indexed, pending };
	} finally {
		reader.close();
	}
}

// If this regresses, repairing a store whose trigram index is still being built leaves the build to index its prompts
// a second time, or commits the rebuilt index apart from the end of the build, so a crash between them does the same.
it("ends a pending trigram build in the transaction in which a repair rebuilds the index", async () => {
	tempDir = TempDir.createSync("@omp-history-storage-trigram-repair-");
	const dbPath = tempDir.join("history.db");
	makeStoreBeforeTrigram(
		dbPath,
		Array.from({ length: 30 }, (_, i): [string, string] => [`alpha prompt ${i}`, "/project"]),
	);
	// The close stops the build before its first step, so the store keeps the whole range to index.
	HistoryStorage.open(dbPath);
	HistoryStorage.close();
	hideFtsAveragesRecord(dbPath);

	const storage = HistoryStorage.open(dbPath);
	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	// Just before the repair ends the build, another connection sees what the repair has committed so far.
	const run = Database.prototype.run;
	let atBuildEnd: { inTransaction: boolean; indexed: number; pending: boolean } | undefined;
	const spy = spyOn(Database.prototype, "run").mockImplementation(function (
		this: Database,
		...args: Parameters<typeof run>
	) {
		if (String(args[0]).includes("DROP TABLE history_trigram_build")) {
			atBuildEnd = { inTransaction: this.inTransaction, ...committedTrigramState(dbPath) };
		}
		return run.apply(this, args);
	} as typeof run);
	try {
		// Written before the build's first step runs, so the repair this write needs finds the build pending.
		const written = storage.add("beta prompt after damage", "/project", "session-b");
		void storage.flush();
		await written;
	} finally {
		spy.mockRestore();
	}

	expect(failures).toEqual([]);
	expect(atBuildEnd).toEqual({ inTransaction: true, indexed: 0, pending: true });
	expect(committedTrigramState(dbPath)).toEqual({ indexed: 31, pending: false });
	checkTrigramIndex(dbPath);
	const found = searchReadingTrigram(() => storage.search("lpha", 100));
	expect(found.trigram).toBe(true);
	expect(found.prompts).toHaveLength(30);
});

// If this regresses, a search by a one- or two-letter word part with a small limit reads and sorts
// every stored prompt instead of walking the newest ones.
it("reads a short word part newest first by the created_at index at a small limit", () => {
	tempDir = TempDir.createSync("@omp-history-storage-small-limit-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	const writer = new Database(dbPath);
	const insert = writer.prepare("INSERT INTO history (prompt, created_at, cwd) VALUES (?, ?, '/repo')");
	for (let i = 0; i < 200; i++) insert.run(`prompt number ${i} with xyq${i}`, LEGACY_TIMESTAMP + i);
	insert.finalize();
	const prepare = spyOn(Database.prototype, "prepare");
	let found: string[];
	let statements: string[];
	try {
		found = storage.search("yq", 1).map(entry => entry.prompt);
		statements = prepare.mock.calls.map(call => String(call[0]));
	} finally {
		prepare.mockRestore();
	}

	// The token-only read binds its LIKE pattern, then its limit; SQLite plans with the bound limit.
	const plans = statements
		.filter(sql => /\bLIKE\b/.test(sql) && !/\bMATCH\b/.test(sql))
		.flatMap(sql =>
			(writer.query(`EXPLAIN QUERY PLAN ${sql}`).all("%yq%", 1) as { detail: string }[]).map(row => row.detail),
		);
	writer.close();
	expect(found).toEqual(["prompt number 199 with xyq199"]);
	expect(plans.some(detail => detail.includes("idx_history_created_at"))).toBe(true);
	expect(plans).not.toContain("USE TEMP B-TREE FOR ORDER BY");
});

it("normalizes per-line trailing whitespace so padded resubmissions upsert instead of duplicating", async () => {
	tempDir = TempDir.createSync("omp-history-storage-normalize-");
	const storage = HistoryStorage.open(tempDir.join("history.db"));

	await storage.add("line one   \t\r\nline two  ", "/projects/first", "first-session");
	await storage.add("line one\nline two", "/projects/second", "second-session");

	const entries = storage.getRecent(10);
	expect(entries).toHaveLength(1);
	expect(entries[0]?.prompt).toBe("line one\nline two");
	expect(entries[0]?.sessionId).toBe("second-session");
});

it("collapses preexisting whitespace-padded duplicates on open, keeping the latest provenance", async () => {
	tempDir = TempDir.createSync("omp-history-storage-padded-");
	const dbPath = tempDir.join("history.db");
	HistoryStorage.open(dbPath);
	HistoryStorage.close();

	const raw = new Database(dbPath);
	const insert = raw.prepare(
		"INSERT INTO history (prompt, created_at, cwd, session_id, use_count) VALUES (?, ?, ?, ?, ?)",
	);
	insert.run("keep me tidy\nplease", 1, "/projects/old", "old-session", 4);
	insert.run("keep me tidy   \nplease", 2, "/projects/new", "new-session", 1);
	raw.run("PRAGMA user_version = 0");
	raw.close();

	const storage = HistoryStorage.open(dbPath);
	const entries = storage.getRecent(10);
	expect(entries).toHaveLength(1);
	expect(entries[0]).toMatchObject({
		prompt: "keep me tidy\nplease",
		created_at: 2,
		cwd: "/projects/new",
		sessionId: "new-session",
		useCount: 5,
	});
	// FTS was rebuilt after the delete+update, so no stale index rows remain.
	expect(storage.search("tidy", 10).map(entry => entry.sessionId)).toEqual(["new-session"]);
});

// #13926: report failed persistence once per outage without changing the log-only promise contract.
it("reports failed writes once per outage and permits persistence after recovery", async () => {
	tempDir = TempDir.createSync("omp-history-storage-write-failure-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	const peer = new Database(dbPath);
	const reportFailure = vi.fn();
	const reportSuccess = vi.fn();
	storage.setErrorListener(reportFailure);
	storage.setAddListener(reportSuccess);
	try {
		peer.run(
			"CREATE TRIGGER reject_prompt BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT, 'write rejected'); END",
		);
		await storage.add("lost while locked", "/project", "session");
		await storage.add("lost again while locked", "/project", "session");
		expect(reportFailure).toHaveBeenCalledTimes(1);
		expect(reportFailure).toHaveBeenCalledWith(expect.any(Error));
		expect(reportSuccess).not.toHaveBeenCalled();
		peer.run("DROP TRIGGER reject_prompt");
		expect(storage.getRecent(10)).toEqual([]);

		await storage.add("lost while locked", "/project", "session");
		expect(reportSuccess).toHaveBeenCalledTimes(1);
		peer.run("CREATE TRIGGER reject_again BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT, 'write rejected'); END");
		await storage.add("lost after recovery", "/project", "session");
		expect(reportFailure).toHaveBeenCalledTimes(2);
		expect(reportSuccess).toHaveBeenCalledTimes(1);
		peer.run("DROP TRIGGER reject_again");
		HistoryStorage.close();
		const reopened = HistoryStorage.open(dbPath);
		expect(reopened.search("locked", 10)).toMatchObject([
			{ prompt: "lost while locked", cwd: "/project", sessionId: "session", useCount: 1 },
		]);
	} finally {
		if (peer.inTransaction) peer.run("ROLLBACK");
		peer.close();
	}
});

// A damaged page cross-linked into `history` decoded BLOBs as prompts, and the
// first Up arrow crashed the editor with `text.replace is not a function`.
it("recalls and searches only text prompts when a row decodes as a BLOB", async () => {
	tempDir = TempDir.createSync("omp-history-storage-blob-");
	const dbPath = tempDir.join("history.db");
	await HistoryStorage.open(dbPath).add("readable prompt", "/project", "session");
	HistoryStorage.close();
	const raw = new Database(dbPath);
	raw.run("INSERT INTO history (prompt, created_at, session_id) VALUES (x'72656164', 4102444800, 'bad-prompt')");
	raw.run(
		"INSERT INTO history (prompt, created_at, use_count, session_id) VALUES ('readable counter', 4102444800, x'01', 'bad-count')",
	);
	raw.close();

	const storage = HistoryStorage.open(dbPath);
	expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["readable prompt"]);
	expect(storage.search("read", 10).map(entry => entry.prompt)).toEqual(["readable prompt"]);
	expect([...storage.matchingSessionExcerpts("read")]).toEqual([["session", "readable prompt"]]);
	// An intact store with odd values is filtered, not quarantined.
	expect(fs.readdirSync(tempDir.path()).filter(name => name.includes(".corrupt-"))).toEqual([]);
});

it("quarantines a store whose newest rows are unreadable and preserves readable history and acceptance links", async () => {
	tempDir = TempDir.createSync("omp-history-storage-salvage-");
	const dbPath = tempDir.join("history.db");
	HistoryStorage.open(dbPath);
	HistoryStorage.close();
	const prompt = (id: number) => `prompt-${String(id).padStart(4, "0")}-${"x".repeat(180)}`;
	const seed = new Database(dbPath);
	// Zero freed space so each prompt's marker appears only on the leaf that holds it.
	seed.run("PRAGMA secure_delete = ON");
	seed.run(`
CREATE TABLE session_titles (session_id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE session_recaps (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, cwd TEXT NOT NULL, recap TEXT NOT NULL, created_at INTEGER NOT NULL);
INSERT INTO session_titles VALUES ('session-a', 'Title A', 1700000000);
INSERT INTO session_recaps (session_id, cwd, recap, created_at) VALUES ('session-a', '/project', 'Recap A', 1700000000);
CREATE TABLE composer_prediction_offers (
	id INTEGER PRIMARY KEY, session_path TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, text TEXT NOT NULL
);
CREATE TABLE composer_prediction_accepts (offer_id INTEGER PRIMARY KEY);
INSERT INTO composer_prediction_offers VALUES
	(47, '/project/session.jsonl', 'session-a', 'turn-a', 'run the tests'),
	(48, '/project/session.jsonl', 'session-a', 'turn-a', 'show the diff');
INSERT INTO composer_prediction_accepts VALUES (48);
	`);
	const insert = seed.prepare("INSERT INTO history (id, prompt, created_at, cwd, session_id) VALUES (?, ?, ?, ?, ?)");
	seed.transaction(() => {
		for (let id = 1; id <= 200; id++) insert.run(id, prompt(id), 1_700_000_000 + id, "/project", "session-a");
	})();
	insert.finalize();
	seed.run("PRAGMA wal_checkpoint(TRUNCATE)");
	const pageSize = seed.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
	seed.close();

	// Destroy the table leaf holding the newest prompts, which recall reads first.
	// The UNIQUE index stores prompts too; table leaves carry b-tree page type 0x0d.
	const bytes = fs.readFileSync(dbPath);
	const pageOf = (id: number) => {
		for (
			let at = bytes.indexOf(prompt(id).slice(0, 12));
			at !== -1;
			at = bytes.indexOf(prompt(id).slice(0, 12), at + 1)
		) {
			const page = Math.floor(at / pageSize);
			if (bytes[page * pageSize] === 0x0d) return page;
		}
		throw new Error(`no table leaf holds prompt ${id}`);
	};
	const damagedPage = pageOf(200);
	const lost = new Set(Array.from({ length: 200 }, (_, index) => index + 1).filter(id => pageOf(id) === damagedPage));
	expect(lost.size).toBeLessThan(50);
	const fd = fs.openSync(dbPath, "r+");
	fs.writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, damagedPage * pageSize);
	fs.closeSync(fd);

	const storage = HistoryStorage.open(dbPath);
	const expected = Array.from({ length: 200 }, (_, index) => 200 - index)
		.filter(id => !lost.has(id))
		.map(prompt);
	expect(storage.getRecent(1000).map(entry => entry.prompt)).toEqual(expected);
	expect(storage.search("prompt 0001", 10).map(entry => entry.prompt)).toEqual([prompt(1)]);
	await storage.add("after recovery", "/project", "session-b");
	expect(storage.getRecent(1)[0]).toMatchObject({ prompt: "after recovery", id: 201 });
	HistoryStorage.close();

	expect(fs.readdirSync(tempDir.path()).some(name => /^history\.db\.corrupt-[^.]+$/.test(name))).toBe(true);
	const db = new Database(dbPath, { readonly: true });
	try {
		expect(db.query("SELECT session_id, title FROM session_titles").all()).toEqual([
			{ session_id: "session-a", title: "Title A" },
		]);
		expect(db.query("SELECT session_id, cwd, recap FROM session_recaps").all()).toEqual([
			{ session_id: "session-a", cwd: "/project", recap: "Recap A" },
		]);
		expect(
			db
				.query(`
			SELECT id, text, offer_id
			FROM composer_prediction_offers LEFT JOIN composer_prediction_accepts ON offer_id = id
			ORDER BY id
		`)
				.all(),
		).toEqual([
			{ id: 47, text: "run the tests", offer_id: null },
			{ id: 48, text: "show the diff", offer_id: 48 },
		]);
		expect(db.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check).toBe("ok");
	} finally {
		db.close();
	}
});

/**
 * Zeroes the root page of the FTS index of the store at `dbPath`; opening the store reads none of it.
 * The TRUNCATE checkpoint from this second connection resets the WAL, so a store already open on
 * `dbPath` drops its cached pages at its next read transaction and reads the damaged page from disk.
 */
function zeroFtsRootPage(dbPath: string): void {
	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name = 'history_fts_data'")
		.get()!;
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const bytes = fs.readFileSync(dbPath);
	bytes.fill(0, (rootpage - 1) * page_size, rootpage * page_size);
	fs.writeFileSync(dbPath, bytes);
}

/**
 * Loses the FTS5 averages record (`history_fts_data` rowid 1) of the store at `dbPath` by renumbering
 * its cell to rowid 0, which keeps the leaf page ordered: `quick_check` still passes while every insert
 * fails with SQLITE_CORRUPT_VTAB. SQLite's defensive mode refuses to edit the shadow table through SQL.
 */
function hideFtsAveragesRecord(dbPath: string): void {
	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name = 'history_fts_data'")
		.get()!;
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const bytes = fs.readFileSync(dbPath);
	const page = (rootpage - 1) * page_size;
	// A small index fits one table-leaf page (type 13): cell count at +3, cell pointers from +8.
	expect(bytes[page]).toBe(13);
	for (let cell = 0; cell < bytes.readUInt16BE(page + 3); cell++) {
		let at = page + bytes.readUInt16BE(page + 8 + 2 * cell);
		while (bytes[at]! & 0x80) at++; // payload length varint
		at++;
		if (bytes[at] === 1) bytes[at] = 0; // one-byte rowid varint
	}
	fs.writeFileSync(dbPath, bytes);
}

/** Rewrites one key of `history`'s unique prompt index in place; `to` must sort where `from` did. */
function retargetUniqueIndexKey(dbPath: string, from: string, to: string): void {
	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, []>(
			"SELECT rootpage FROM sqlite_master WHERE type = 'index' AND tbl_name = 'history' AND name LIKE 'sqlite_autoindex_%'",
		)
		.get()!;
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const bytes = fs.readFileSync(dbPath);
	const page = bytes.subarray((rootpage - 1) * page_size, rootpage * page_size);
	// A small index fits one index-leaf page (type 10).
	expect(page[0]).toBe(10);
	const at = page.indexOf(from);
	expect(at).toBeGreaterThan(0);
	expect(page.indexOf(from, at + 1)).toBe(-1);
	page.write(to, at);
	fs.writeFileSync(dbPath, bytes);
}

/** A quarantined store, counted once: its `-wal`/`-shm` copies exist only where SQLite left those files. */
function isQuarantinedStore(name: string): boolean {
	return name.startsWith("history.db.corrupt-") && !name.endsWith("-wal") && !name.endsWith("-shm");
}

it("repairs a full-text index damaged under an open store on the next write, keeping every prompt", async () => {
	tempDir = TempDir.createSync("omp-history-fts-damage-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");

	zeroFtsRootPage(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("beta prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(storage.search("beta", 10)).toMatchObject([
		{ prompt: "beta prompt after damage", cwd: "/project", sessionId: "session-b" },
	]);
	const backups = fs.readdirSync(tempDir.path()).filter(isQuarantinedStore);
	expect(backups).toHaveLength(1);
});

/** Root page of the table or index `name`, and the page size. */
function rootPage(db: Database, name: string): { rootpage: number; page_size: number } {
	return db
		.query<{ rootpage: number; page_size: number }, [string]>(
			"SELECT rootpage, page_size FROM sqlite_master, pragma_page_size WHERE name = ?",
		)
		.get(name)!;
}

/** The leaf page holding the smallest or the greatest key of the b-tree of `name`. */
function edgeLeaf(db: Database, name: string, edge: "first" | "last"): number {
	const { rootpage, page_size } = rootPage(db, name);
	let page = rootpage;
	const image = db.serialize();
	for (;;) {
		const at = (page - 1) * page_size;
		// Interior pages (types 2 and 5) keep their last child at +8 and the cell pointers from +12.
		if (image[at] !== 2 && image[at] !== 5) return page;
		page = image.readUInt32BE(edge === "last" ? at + 8 : at + image.readUInt16BE(at + 12));
	}
}

/** Overwrites the newest copy of `page` in the log, which an open store reads through the shared index. */
function damagePageInWal(
	dbPath: string,
	page: number,
	pageSize: number,
	content: Uint8Array = Buffer.alloc(pageSize),
): void {
	const wal = fs.readFileSync(`${dbPath}-wal`);
	// A 32-byte header, then frames of a 24-byte header (page number, commit size, salts, checksums) and a page.
	const salts = wal.subarray(16, 24);
	let newest = -1;
	for (let at = 32; at + 24 + pageSize <= wal.length; at += 24 + pageSize) {
		if (wal.readUInt32BE(at) === page && wal.subarray(at + 8, at + 16).equals(salts)) newest = at;
	}
	expect(newest).toBeGreaterThan(0);
	wal.set(content, newest + 24);
	fs.writeFileSync(`${dbPath}-wal`, wal);
}

/** Commits from another connection, which makes the open store drop its cached pages. */
function commitFromPeer(dbPath: string): void {
	const db = new Database(dbPath);
	db.run("CREATE TABLE IF NOT EXISTS peer (id INTEGER)");
	db.run("INSERT INTO peer VALUES (1)");
	db.close();
}

/** Zeroes the newest copy in the log of the last leaf, often the only page, of each table and index in `names`. */
function damageLastLeavesInWal(dbPath: string, names: string[]): void {
	const db = new Database(dbPath);
	const { page_size } = rootPage(db, "history");
	const leaves = names.map(name => edgeLeaf(db, name, "last"));
	db.close();
	commitFromPeer(dbPath);
	for (const leaf of leaves) damagePageInWal(dbPath, leaf, page_size);
}

/**
 * Opens a store with `long` as prompt 1 and short prompts in `history.db`. A reader then holds back a checkpoint:
 * `change` reaches `history.db`, but the newest copy of the table page with prompt 1 stays in the log and is damaged.
 */
async function openWithPartialCheckpoint(
	dbPath: string,
	long: string,
	change: (storage: HistoryStorage) => Promise<void>,
): Promise<HistoryStorage> {
	const storage = HistoryStorage.open(dbPath);
	await storage.add(long, "/project", "session-a");
	await addAlphaPrompts(storage);
	using peer = new Database(dbPath);
	// More table pages, so that the first one is in `history.db` before the change.
	const insert = peer.query("INSERT INTO history (prompt, created_at) VALUES (?, 1)");
	peer.transaction(() => {
		for (let i = 0; i < 60; i++) insert.run(`filler ${i} ${"y".repeat(100)}`);
	})();
	peer.run("PRAGMA wal_checkpoint(TRUNCATE)");
	await change(storage);
	using reader = new Database(dbPath);
	reader.run("BEGIN");
	reader.query("SELECT count(*) FROM history").get();
	await storage.add("alpha prompt 0", "/project", "session-a");
	const { log, checkpointed } = peer
		.query<{ log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(PASSIVE)")
		.get()!;
	expect(checkpointed).toBeGreaterThan(0);
	expect(checkpointed).toBeLessThan(log);
	reader.run("COMMIT");
	const page = edgeLeaf(peer, "history", "first");
	commitFromPeer(dbPath);
	damagePageInWal(dbPath, page, rootPage(peer, "history").page_size);
	return storage;
}

const ALPHAS = Array.from({ length: 400 }, (_, i) => `alpha ${String(i).padStart(3, "0")} ${"x".repeat(100)}`);

/**
 * Opens a store with ALPHAS in `history.db`, enough that its b-trees have several leaves. Its log has a damaged copy of
 * the last page of ALPHAS and, in later frames, ten late prompts. Storing the last of ALPHAS again reads the damaged page.
 * `change` runs just before the damage, and `damage` gives the page to put there instead of zeroes.
 */
async function openWithDamageBeforeLatePrompts(
	dbPath: string,
	change?: (storage: HistoryStorage, store: Database) => void,
	damage?: (store: Database) => Uint8Array,
): Promise<HistoryStorage> {
	const storage = HistoryStorage.open(dbPath);
	const seed = new Database(dbPath);
	const insert = seed.query("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES (?, 1, '/p', 'a')");
	seed.transaction(() => ALPHAS.forEach(prompt => void insert.run(prompt)))();
	seed.run("PRAGMA wal_checkpoint(TRUNCATE)");
	const { page_size } = rootPage(seed, "history");
	const page = edgeLeaf(seed, "history", "last");
	// Fill that leaf up, so later prompts go to another one.
	for (let i = 0; edgeLeaf(seed, "history", "last") === page; i++) insert.run(`filler ${i} ${"y".repeat(500)}`);
	await Promise.all(Array.from({ length: 10 }, (_, i) => storage.add(`aardvark ${i}`, "/p", "b")));
	change?.(storage, seed);
	const content = damage?.(seed);
	seed.close();
	commitFromPeer(dbPath);
	damagePageInWal(dbPath, page, page_size, content);
	return storage;
}

/** Which of ALPHAS recall no longer lists, by position. */
function missingAlphas(storage: HistoryStorage): number[] {
	const stored = new Set(storage.search("alpha", 1000).map(entry => entry.prompt));
	return ALPHAS.flatMap((prompt, index) => (stored.has(prompt) ? [] : [index]));
}

/**
 * Opens a store with 30 prompts in `history.db` and newer, damaged copies of the pages of `damaged` in its log.
 * `change` runs just before the damage.
 */
async function openWithDamagedLog(
	dbPath: string,
	damaged = ["history"],
	change?: (storage: HistoryStorage) => void,
): Promise<HistoryStorage> {
	const storage = HistoryStorage.open(dbPath);
	await addAlphaPrompts(storage);
	const peer = new Database(dbPath);
	peer.run("PRAGMA wal_checkpoint(TRUNCATE)");
	peer.close();
	await storage.add("beta prompt in the log", "/project", "session-a");
	change?.(storage);
	damageLastLeavesInWal(dbPath, damaged);
	return storage;
}

/** Adds 30 prompts in one flush; awaiting them one at a time would wait out the flush delay 30 times. */
async function addAlphaPrompts(storage: HistoryStorage): Promise<void> {
	await Promise.all(Array.from({ length: 30 }, (_, i) => storage.add(`alpha prompt ${i}`, "/project", "session-a")));
}

it("brings back lost prompts but not deleted ones when a history page in the log is damaged", async () => {
	tempDir = TempDir.createSync("omp-history-wal-deleted-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamageBeforeLatePrompts(dbPath, (store, db) => {
		// One on an intact page, one on the page damaged next, and one deleted and then stored again.
		for (const index of [0, 395, 5]) store.delete(index + 1);
		db.run("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES (?, 2, '/p', 'again')", [ALPHAS[5]!]);
	});
	await storage.add(ALPHAS[399]!, "/p", "c");

	expect(missingAlphas(storage)).toEqual([0, 395]);
	expect(storage.search(ALPHAS[5]!, 1)).toMatchObject([{ sessionId: "again", useCount: 1 }]);
	expect(storage.search("aardvark", 100)).toHaveLength(10);
});

it("restores the prompts of a history page that the log replaced with a page of another table", async () => {
	tempDir = TempDir.createSync("omp-history-wal-foreign-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamageBeforeLatePrompts(dbPath, undefined, store => {
		const { page_size } = rootPage(store, "history");
		const page = edgeLeaf(store, "history_fts_data", "last");
		return Buffer.from(store.serialize().subarray((page - 1) * page_size, page * page_size));
	});
	await storage.add(ALPHAS[399]!, "/p", "c");

	expect(missingAlphas(storage)).toEqual([]);
});

it("restores the prompts of a damaged log page when the disk has room for one copy of the store", async () => {
	tempDir = TempDir.createSync("omp-history-wal-one-copy-");
	const dir = tempDir.path();
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamageBeforeLatePrompts(dbPath, store => store.delete(1));
	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	const copy = fs.copyFileSync.bind(fs);
	vi.spyOn(fs, "copyFileSync").mockImplementation((source, target, mode) => {
		if (source.toString() === dbPath && fs.readdirSync(dir).some(isQuarantinedStore)) {
			fs.writeFileSync(target.toString(), "partial");
			throw Object.assign(new Error("ENOSPC: no space left on device, copyfile"), { code: "ENOSPC" });
		}
		copy(source, target, mode);
	});
	try {
		await storage.add(ALPHAS[399]!, "/p", "c");
	} finally {
		vi.restoreAllMocks();
	}

	expect(failures).toEqual([]);
	expect(missingAlphas(storage)).toEqual([0]);
	expect(storage.search("aardvark", 100)).toHaveLength(10);
	expect(fs.readdirSync(dir).filter(isQuarantinedStore)).toHaveLength(1);
});

it("brings no prompt back when the unique index cannot be read", async () => {
	tempDir = TempDir.createSync("omp-history-wal-damage-unique-");
	const dbPath = tempDir.join("history.db");
	const storage = await openWithDamagedLog(dbPath, ["history", "sqlite_autoindex_history_1"]);
	await storage.add("gamma prompt after damage", "/project", "session-b");

	expect(storage.search("alpha", 100)).toEqual([]);
	expect(storage.search("gamma", 10)).toHaveLength(1);
});

it.each([
	["later", 60],
	["earlier, after the clock was set back", -3600],
])("restores a prompt submitted again only in the log without its old session: %s", async (_, shift) => {
	tempDir = TempDir.createSync("omp-history-wal-resubmitted-");
	const dbPath = tempDir.join("history.db");
	const resubmittedAt = Math.floor(Date.now() / 1000) + shift;
	const storage = await openWithDamagedLog(dbPath, ["history"], store => {
		const now = vi.spyOn(Date, "now").mockReturnValue(resubmittedAt * 1000);
		try {
			void store.add("alpha prompt 3", "/new", "session-b");
			void store.flush();
		} finally {
			now.mockRestore();
		}
	});
	await storage.add("gamma prompt after damage", "/project", "session-c");

	const restored = storage.getRecent(100).find(entry => entry.prompt === "alpha prompt 3");
	expect(restored?.created_at).toBe(resubmittedAt);
	expect(restored?.cwd).toBeUndefined();
	expect(restored?.sessionId).toBeUndefined();
	expect(storage.getRecent(100, { cwd: "/project", sessionId: "session-a" })).toHaveLength(29);

	deleteHistoryRowsForSessions(dbPath, ["session-a"]);
	expect(storage.search("alpha", 100).map(entry => entry.prompt)).toEqual(["alpha prompt 3"]);
});

it.each([
	["only in the log", false, [3, undefined, undefined]],
	["already in history.db", true, [3, "/new", "c"]],
] as const)(
	"restores a prompt with its newest time when an outdated index page lists an older one: submitted again %s",
	async (_, saved, expected) => {
		tempDir = TempDir.createSync("omp-history-wal-resubmitted-outdated-");
		const dbPath = tempDir.join("history.db");
		let oldTimes = 0;
		let pageSize = 0;
		let outdated: Uint8Array | undefined;
		const storage = await openWithDamageBeforeLatePrompts(dbPath, (store, db) => {
			// Enough other prompts that the old and the new time of the prompt are on different leaves.
			const insert = db.query("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES (?, 2, '/p', 'b')");
			db.transaction(() => {
				for (let i = 0; i < 1000; i++) insert.run(`other ${i}`);
			})();
			oldTimes = edgeLeaf(db, "idx_history_created_at", "last");
			pageSize = rootPage(db, "history").page_size;
			outdated = Buffer.from(db.serialize().subarray((oldTimes - 1) * pageSize, oldTimes * pageSize));
			db.run("UPDATE history SET created_at = 3, cwd = '/new', session_id = 'c' WHERE id = 396");
			if (saved) db.run("PRAGMA wal_checkpoint(TRUNCATE)");
			// Puts the table page and the outdated index page in the log, also after the checkpoint.
			for (const id of [397, 398]) store.delete(id);
		});
		damagePageInWal(dbPath, oldTimes, pageSize, outdated);
		await storage.add(ALPHAS[399]!, "/p", "c");

		const [restored] = storage.search(ALPHAS[395]!, 1);
		expect(restored?.prompt).toBe(ALPHAS[395]!);
		expect([restored?.created_at, restored?.cwd, restored?.sessionId]).toEqual([...expected]);
		expect(missingAlphas(storage)).toEqual([396, 397]);
	},
);

it("does not store a mix of two long prompts when a checkpoint was cut short before the damage", async () => {
	tempDir = TempDir.createSync("omp-history-wal-partial-checkpoint-");
	const dbPath = tempDir.join("history.db");
	const words = (letter: string) =>
		Array.from({ length: 1000 }, (_, i) => letter + String(i).padStart(4, "0")).join(" ");
	const storage = await openWithPartialCheckpoint(dbPath, words("a"), async store => {
		// The new row of the first prompt frees the overflow pages of the old one, and the second prompt takes them.
		await store.add(words("a"), "/b", "session-b");
		await store.add(words("b"), "/project", "session-b");
	});
	// On the damaged page, so storing it again starts the repair.
	await storage.add("alpha prompt 0", "/project", "session-c");

	const long = storage.getRecent(100).filter(entry => entry.prompt.length > 1000);
	expect(long.map(entry => entry.prompt)).toEqual([words("b")]);
	expect(storage.search("alpha", 100)).toHaveLength(30);
});

it("restores a long prompt without the project and session that a checkpoint cut short can have mixed up", async () => {
	tempDir = TempDir.createSync("omp-history-wal-partial-details-");
	const dbPath = tempDir.join("history.db");
	const long = "long ".repeat(850).trim();
	const storage = await openWithPartialCheckpoint(dbPath, long, async store => {
		// The second new row takes the overflow page of the row in `history.db`.
		await store.add(long, "/another/project", "session-b");
		await store.add(long, "/b", "session-c");
	});
	await storage.add("alpha prompt 0", "/project", "session-c");

	const restored = storage.getRecent(100).find(entry => entry.prompt === long);
	expect(restored).toBeDefined();
	expect(restored?.cwd).toBeUndefined();
	expect(restored?.sessionId).toBeUndefined();
});

it.each([
	["the chronological index", ["history"]],
	["the full-text index alone", ["history", "idx_history_created_at"]],
])("does not bring back a deleted prompt that the unique index still lists: %s shows it", async (_, damaged) => {
	tempDir = TempDir.createSync("omp-history-wal-damage-outdated-");
	const dbPath = tempDir.join("history.db");
	let outdated: Uint8Array | undefined;
	const uniqueIndex = (db: Database) => rootPage(db, "sqlite_autoindex_history_1");
	const storage = await openWithDamagedLog(dbPath, damaged, store => {
		using db = new Database(dbPath);
		const { rootpage, page_size } = uniqueIndex(db);
		outdated = Buffer.from(db.serialize().subarray((rootpage - 1) * page_size, rootpage * page_size));
		store.delete(4);
	});
	const db = new Database(dbPath);
	const { rootpage, page_size } = uniqueIndex(db);
	db.close();
	damagePageInWal(dbPath, rootpage, page_size, outdated);
	await storage.add("gamma prompt after damage", "/project", "session-b");

	const prompts = storage.search("alpha", 100).map(entry => entry.prompt);
	expect(prompts).not.toContain("alpha prompt 3");
	expect(prompts).toHaveLength(29);
});

it("repairs a stale chronological index on resubmission without replacing the history store", async () => {
	tempDir = TempDir.createSync("omp-history-index-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	await storage.add("original prompt", "/project", "session-a");
	const db = new Database(dbPath);
	const { rootpage } = db
		.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name = 'idx_history_created_at'")
		.get()!;
	const { page_size } = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
	const bytes = await Bun.file(dbPath).bytes();
	const lastTimestampByte = rootpage * page_size - 1;
	bytes[lastTimestampByte] = bytes[lastTimestampByte]! ^ 1;
	await Bun.write(dbPath, bytes);
	const damaged = new Database(dbPath, { readonly: true });
	try {
		expect(damaged.query("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
		expect(damaged.query("PRAGMA integrity_check(history)").get()).toEqual({
			integrity_check: expect.stringContaining("idx_history_created_at"),
		});
	} finally {
		damaged.close();
	}
	await storage.add("original prompt", "/other", "session-b");
	await storage.add("another prompt", "/project", "session-c");
	expect(storage.search("original", 10)).toMatchObject([{ sessionId: "session-b", cwd: "/other", useCount: 2 }]);
	expect(storage.getRecent(10)).toHaveLength(2);
	expect(fs.readdirSync(tempDir.path()).filter(isQuarantinedStore)).toEqual([]);
	const repaired = new Database(dbPath, { readonly: true });
	try {
		expect(repaired.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
	} finally {
		repaired.close();
	}
});

it("salvages a store whose stale unique index let a prompt in twice, merging the copies", async () => {
	tempDir = TempDir.createSync("omp-history-unique-index-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");
	retargetUniqueIndexKey(dbPath, "alpha prompt 7", "alpha prompt 6");
	const db = new Database(dbPath);
	try {
		db.run("INSERT INTO history (prompt, created_at, cwd, session_id) VALUES ('alpha prompt 7', 1, '/other', 'x')");
		expect(db.query("SELECT count(*) AS n FROM history NOT INDEXED WHERE prompt = 'alpha prompt 7'").get()).toEqual({
			n: 2,
		});
	} finally {
		db.close();
	}
	hideFtsAveragesRecord(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("beta prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(storage.search("beta", 10)).toMatchObject([{ prompt: "beta prompt after damage" }]);
	const recent = storage.getRecent(100);
	expect(recent).toHaveLength(31);
	expect(recent.filter(entry => entry.prompt === "alpha prompt 7")).toMatchObject([
		{ cwd: "/project", sessionId: "session-a", useCount: 2 },
	]);
	expect(fs.readdirSync(tempDir.path()).filter(isQuarantinedStore)).toHaveLength(1);
});

it("rebuilds a full-text index whose damage passes quick_check, so writes resume", async () => {
	tempDir = TempDir.createSync("omp-history-fts-averages-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");
	hideFtsAveragesRecord(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	await storage.add("beta prompt after damage", "/project", "session-b");

	expect(failures).toEqual([]);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(storage.search("beta", 10)).toMatchObject([{ prompt: "beta prompt after damage" }]);
});

// Windows cannot move a store aside while a handle holds it, so no handle outlives its file there.
it.skipIf(process.platform === "win32")(
	"writes to the store at its path after another process replaced the file",
	async () => {
		tempDir = TempDir.createSync("omp-history-replaced-");
		const dbPath = tempDir.join("history.db");
		const storage = HistoryStorage.open(dbPath);
		await storage.add("before the move", "/project", "session-a");
		for (const suffix of ["", "-wal", "-shm"]) {
			if (fs.existsSync(dbPath + suffix)) fs.renameSync(dbPath + suffix, `${dbPath}.moved${suffix}`);
		}

		await storage.add("after the move", "/project", "session-a");

		const db = new Database(dbPath, { readonly: true });
		try {
			expect(db.query("SELECT prompt FROM history").all()).toEqual([{ prompt: "after the move" }]);
		} finally {
			db.close();
		}
	},
);

it("keeps recall working when a damaged store cannot be moved aside, and repairs it on a later write", async () => {
	tempDir = TempDir.createSync("omp-history-fts-damage-held-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");

	zeroFtsRootPage(dbPath);

	holdStoreFiles(dbPath);
	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	const dir = tempDir.path();
	const backups = () => fs.readdirSync(dir).filter(isQuarantinedStore);
	try {
		// Each held write retries the repair; a failed attempt keeps no copy of the store.
		for (const prompt of ["beta one while held", "beta two while held", "beta three while held"]) {
			await storage.add(prompt, "/project", "session-b");
		}
	} finally {
		vi.restoreAllMocks();
	}

	// The outage is reported once, and recall keeps working on the store left in place.
	expect(failures).toHaveLength(1);
	expect(backups()).toEqual([]);
	expect(storage.getRecent(100)).toHaveLength(30);

	await storage.add("gamma prompt after release", "/project", "session-c");
	expect(storage.search("gamma", 10)).toMatchObject([
		{ prompt: "gamma prompt after release", cwd: "/project", sessionId: "session-c" },
	]);
	expect(storage.search("alpha", 100)).toHaveLength(30);
	expect(backups()).toHaveLength(1);
});

it("skips a delete while a damaged store cannot be reopened, and repairs it on a later write", async () => {
	tempDir = TempDir.createSync("omp-history-damage-unreachable-");
	const dbPath = tempDir.join("history.db");
	const storage = HistoryStorage.open(dbPath);
	for (let i = 0; i < 30; i++) await storage.add(`alpha prompt ${i}`, "/project", "session-a");
	// An undecodable row atop the recent window makes reopening the damaged store as it is fail too.
	const peer = new Database(dbPath);
	peer.run("INSERT INTO history (prompt, created_at) VALUES ('undecodable', 'not a time')");
	peer.close();

	zeroFtsRootPage(dbPath);

	const failures: unknown[] = [];
	storage.setErrorListener(error => failures.push(error));
	holdStoreFiles(dbPath);
	try {
		// The picker lists a still-queued prompt; deleting an entry writes that prompt first, which
		// finds the damage and, unable to repair or reopen the store, leaves it closed.
		void storage.add("beta prompt while held", "/project", "session-b");
		const target = storage.getRecent(100).find(entry => entry.prompt === "alpha prompt 0")!;
		storage.delete(target.id);
	} finally {
		vi.restoreAllMocks();
	}
	expect(failures).toHaveLength(1);

	await storage.add("gamma prompt after release", "/project", "session-c");
	expect(storage.search("gamma", 10)).toMatchObject([
		{ prompt: "gamma prompt after release", cwd: "/project", sessionId: "session-c" },
	]);
	// The skipped delete left its prompt in place.
	expect(storage.search("alpha", 100)).toHaveLength(30);
});

/** Makes unlinking the store at `dbPath` fail as on Windows while another process holds its files open. */
function holdStoreFiles(dbPath: string): void {
	const held = new Set(["", "-wal", "-shm", "-journal"].map(suffix => `${dbPath}${suffix}`));
	const unlink = fs.unlinkSync.bind(fs);
	vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
		if (held.has(file.toString())) {
			throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${file}'`), { code: "EBUSY" });
		}
		return unlink(file);
	});
}
