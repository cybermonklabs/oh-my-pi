import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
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
	tempDir = TempDir.createSync("@omp-history-storage-legacy-");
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
	tempDir = TempDir.createSync("@omp-history-storage-deduplicate-");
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
	tempDir = TempDir.createSync("@omp-history-storage-use-count-");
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
		// Written during the build, so the insert trigger indexes it rather than the build.
		storage.add("commit the release", "/repo");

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
	tempDir = TempDir.createSync("@omp-history-storage-normalize-");
	const storage = HistoryStorage.open(tempDir.join("history.db"));

	await storage.add("line one   \t\r\nline two  ", "/projects/first", "first-session");
	await storage.add("line one\nline two", "/projects/second", "second-session");

	const entries = storage.getRecent(10);
	expect(entries).toHaveLength(1);
	expect(entries[0]?.prompt).toBe("line one\nline two");
	expect(entries[0]?.sessionId).toBe("second-session");
});

it("collapses preexisting whitespace-padded duplicates on open, keeping the latest provenance", async () => {
	tempDir = TempDir.createSync("@omp-history-storage-padded-");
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
	tempDir = TempDir.createSync("@omp-history-storage-write-failure-");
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
	tempDir = TempDir.createSync("@omp-history-storage-blob-");
	const dbPath = tempDir.join("history.db");
	await HistoryStorage.open(dbPath).add("readable prompt", "/project", "session");
	HistoryStorage.close();
	const raw = new Database(dbPath);
	raw.run("INSERT INTO history (prompt, created_at) VALUES (x'72656164', 4102444800)");
	raw.run("INSERT INTO history (prompt, created_at, use_count) VALUES ('readable counter', 4102444800, x'01')");
	raw.close();

	const storage = HistoryStorage.open(dbPath);
	expect(storage.getRecent(10).map(entry => entry.prompt)).toEqual(["readable prompt"]);
	expect(storage.search("read", 10).map(entry => entry.prompt)).toEqual(["readable prompt"]);
	// An intact store with odd values is filtered, not quarantined.
	expect(fs.readdirSync(tempDir.path()).filter(name => name.includes(".corrupt-"))).toEqual([]);
});

it("quarantines a store whose newest rows are unreadable and keeps every readable prompt, title, and recap", async () => {
	tempDir = TempDir.createSync("@omp-history-storage-salvage-");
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
		expect(db.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check).toBe("ok");
	} finally {
		db.close();
	}
});
