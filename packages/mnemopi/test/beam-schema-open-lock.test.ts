/**
 * Opening a memory bank must not write it, and a write must not wait for a disk sync on every commit: omp runs
 * both on its main thread. Before, `initBeam` dropped and recreated two FTS triggers on every open, taking the
 * write lock and committing four times, and every commit synced the WAL (`synchronous=FULL`). On a disk under
 * heavy writes each sync waited for an ext4 journal commit, and the thread stopped for minutes.
 */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initBeam } from "../src/core/beam/schema";
import { closeQuietly, enablePragmas, openDatabase } from "../src/db";

function triggerSql(db: Database, name: string): string | undefined {
	return db
		.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
		.get(name)?.sql;
}

/** Changes each time another connection commits to the database `db` reads. */
function dataVersion(db: Database): number {
	return db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? -1;
}

/**
 * The statements `db.run` completes from now on, each passed to `before` first. A statement that fails
 * is not recorded: the open's read pass tries an outdated trigger's drop under `query_only`, which
 * SQLite refuses before it changes anything.
 */
function recordStatements(db: Database, before: (sql: string) => void = () => {}): string[] {
	const run = db.run.bind(db);
	const statements: string[] = [];
	spyOn(db, "run").mockImplementation(<Params extends SQLQueryBindings[]>(sql: string, ...bindings: Params[]) => {
		before(sql.trim());
		const result = run(sql, ...bindings);
		statements.push(sql.trim());
		return result;
	});
	return statements;
}

/** Matches both forms an open may create wm_ai with: this version's and the one before it. */
const CREATE_WM_AI = /^CREATE TRIGGER (IF NOT EXISTS )?wm_ai\b/;

function injectedFailure(): Error {
	return Object.assign(new Error("injected failure between the drop and the create"), { code: "SQLITE_IOERR" });
}

it("repairs an obsolete FTS trigger and then opens without acquiring a write lock", () => {
	using dir = TempDir.createSync();
	const dbPath = dir.join("mnemopi.db");
	using peer = openDatabase(dbPath);
	initBeam(peer);
	peer.run("DROP TRIGGER wm_ai");
	peer.run(`CREATE TRIGGER wm_ai AFTER INSERT ON working_memory BEGIN
		INSERT INTO fts_working(id, content) VALUES (new.id, new.content);
	END`);
	initBeam(peer);
	peer.run("INSERT INTO working_memory (id, content, embed_text) VALUES ('m1', 'raw', 'cleaned')");

	using reader = openDatabase(dbPath);
	reader.run("PRAGMA busy_timeout = 0");
	peer.run("BEGIN IMMEDIATE");
	try {
		peer.run("INSERT INTO scratchpad (id, content) VALUES ('peer', 'writing')");
		initBeam(reader);
		expect(reader.query("SELECT content FROM fts_working WHERE id = 'm1'").get()).toEqual({ content: "cleaned" });
	} finally {
		peer.run("ROLLBACK");
	}
});

describe("initBeam on a bank another process is writing", () => {
	let dir: TempDir | undefined;

	afterEach(async () => {
		await dir?.remove();
		dir = undefined;
	});

	function createdBank(prefix: string): string {
		dir = TempDir.createSync(prefix);
		const dbPath = path.join(dir.path(), "mnemopi.db");
		const created = openDatabase(dbPath);
		initBeam(created);
		closeQuietly(created);
		return dbPath;
	}

	/** A bank whose wm_ai trigger an older version made with another body, so the next open must replace it. */
	function outdatedBank(prefix: string): string {
		const dbPath = createdBank(prefix);
		const db = openDatabase(dbPath);
		try {
			db.run("DROP TRIGGER wm_ai");
			db.run(`CREATE TRIGGER wm_ai AFTER INSERT ON working_memory BEGIN
				INSERT INTO fts_working(id, content) VALUES (new.id, new.content);
			END`);
		} finally {
			closeQuietly(db);
		}
		return dbPath;
	}

	it("opens a current bank without taking the write lock", () => {
		const dbPath = createdBank("@mnemopi-beam-lock-");
		const peer = openDatabase(dbPath);
		const db = openDatabase(dbPath);
		try {
			peer.run("BEGIN IMMEDIATE");
			peer.run("INSERT INTO scratchpad (id, content) VALUES ('peer', 'writing')");
			db.run("PRAGMA busy_timeout = 0");
			initBeam(db);
		} finally {
			peer.run("ROLLBACK");
			closeQuietly(db);
			closeQuietly(peer);
		}
	});

	it("commits nothing when it opens a current bank, also one whose triggers an older version made", () => {
		const dbPath = createdBank("@mnemopi-beam-no-commit-");
		const peer = openDatabase(dbPath);
		const db = openDatabase(dbPath);
		try {
			// The version before this one made each trigger with `CREATE TRIGGER IF NOT EXISTS` and the same body.
			// SQLite stores it without `IF NOT EXISTS`, so a bank that version made reads as current.
			peer.run("DROP TRIGGER wm_ai");
			peer.run(`CREATE TRIGGER IF NOT EXISTS wm_ai AFTER INSERT ON working_memory BEGIN
			INSERT INTO fts_working(id, content) VALUES (new.id, COALESCE(new.embed_text, new.content));
		END`);
			peer.run("DROP TRIGGER wm_au");
			peer.run(`CREATE TRIGGER IF NOT EXISTS wm_au AFTER UPDATE OF content, embed_text ON working_memory BEGIN
			DELETE FROM fts_working WHERE id = old.id;
			INSERT INTO fts_working(id, content) VALUES (new.id, COALESCE(new.embed_text, new.content));
		END`);
			const before = dataVersion(peer);
			initBeam(db);
			expect(dataVersion(peer)).toBe(before);
		} finally {
			closeQuietly(db);
			closeQuietly(peer);
		}
	});

	it("replaces an outdated working-memory trigger, and the next open commits nothing", () => {
		const dbPath = outdatedBank("@mnemopi-beam-trigger-");
		const db = openDatabase(dbPath);
		const watcher = openDatabase(dbPath);
		try {
			initBeam(db);
			expect(triggerSql(db, "wm_ai")).toContain("COALESCE(new.embed_text, new.content)");
			db.run("INSERT INTO working_memory (id, content, embed_text) VALUES ('m1', 'raw', 'cleaned')");
			expect(db.query("SELECT content FROM fts_working WHERE id = 'm1'").get()).toEqual({ content: "cleaned" });

			const before = dataVersion(watcher);
			initBeam(db);
			expect(dataVersion(watcher)).toBe(before);
		} finally {
			closeQuietly(watcher);
			closeQuietly(db);
		}
	});

	it("an open that waits for the write lock while a peer replaces the trigger drops nothing", async () => {
		const dbPath = outdatedBank("@mnemopi-beam-overlap-");
		// The peer is another process: it replaces the trigger inside its own transaction and says so, then
		// holds the write lock until this open asks for it. The open blocks this thread in SQLite's busy
		// handler, so it signals by creating a file just before its BEGIN IMMEDIATE; the peer watches for
		// the file and commits. No step waits for a set time.
		const signal = path.join(dir!.path(), "open-wants-the-lock");
		const peerScript = path.join(dir!.path(), "peer.ts");
		fs.writeFileSync(
			peerScript,
			`import * as fs from "node:fs";
import * as path from "node:path";
import { initBeam } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/core/beam/schema"))};
import { closeQuietly, openDatabase } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/db"))};
const [dbPath, signal] = process.argv.slice(2);
const { promise: signalled, resolve } = Promise.withResolvers<void>();
const watcher = fs.watch(path.dirname(signal), () => {
	if (fs.existsSync(signal)) resolve();
});
if (fs.existsSync(signal)) resolve();
const db = openDatabase(dbPath);
db.run("BEGIN IMMEDIATE");
initBeam(db);
console.log("replaced");
await signalled;
watcher.close();
db.run("COMMIT");
closeQuietly(db);
`,
		);
		const peer = Bun.spawn([process.execPath, peerScript, dbPath, signal], { stdout: "pipe", stderr: "inherit" });
		const db = openDatabase(dbPath);
		const probe = openDatabase(dbPath);
		probe.run("PRAGMA busy_timeout=0");
		try {
			const reader = peer.stdout.getReader();
			let said = "";
			while (!said.includes("replaced")) {
				const chunk = await reader.read();
				if (chunk.done) break;
				said += new TextDecoder().decode(chunk.value);
			}
			expect(said).toContain("replaced");
			expect(triggerSql(db, "wm_ai")).toContain("VALUES (new.id, new.content)");
			let lockHeldAtAttempt: boolean | undefined;
			const statements = recordStatements(db, sql => {
				// The open asks for the write lock with BEGIN IMMEDIATE. An open that rewrites the trigger in
				// autocommit asks with that write; its other CREATE ... IF NOT EXISTS statements change nothing.
				const asksForTheLock =
					sql === "BEGIN IMMEDIATE" ||
					(!db.inTransaction && /^(DROP|CREATE) TRIGGER (IF (NOT )?EXISTS )?wm_a[iu]\b/.test(sql));
				if (!asksForTheLock || lockHeldAtAttempt !== undefined) return;
				try {
					probe.run("BEGIN IMMEDIATE");
					probe.run("ROLLBACK");
					lockHeldAtAttempt = false;
				} catch {
					lockHeldAtAttempt = true;
				}
				fs.writeFileSync(signal, "");
			});
			initBeam(db);
			// The peer still held the write lock when this open asked for it.
			expect(lockHeldAtAttempt).toBe(true);
			expect(statements.filter(sql => sql.startsWith("DROP TRIGGER"))).toEqual([]);
			expect(triggerSql(db, "wm_ai")).toContain("COALESCE(new.embed_text, new.content)");
		} finally {
			if (!fs.existsSync(signal)) peer.kill();
			expect(await peer.exited).toBe(0);
			closeQuietly(probe);
			closeQuietly(db);
		}
	});

	it("a replacement that fails after its drop leaves the old trigger, and no memory goes unindexed", () => {
		const dbPath = outdatedBank("@mnemopi-beam-failed-replace-");
		const db = openDatabase(dbPath);
		const peer = openDatabase(dbPath);
		try {
			recordStatements(db, sql => {
				if (CREATE_WM_AI.test(sql)) throw injectedFailure();
			});
			expect(() => initBeam(db)).toThrow("injected failure");
			expect(triggerSql(peer, "wm_ai")).toContain("VALUES (new.id, new.content)");
			peer.run("INSERT INTO working_memory (id, content) VALUES ('m2', 'kept')");
			expect(peer.query("SELECT content FROM fts_working WHERE id = 'm2'").get()).toEqual({ content: "kept" });
		} finally {
			closeQuietly(peer);
			closeQuietly(db);
		}
	});

	it("a replacement that fails inside a caller's transaction leaves the old trigger when the caller commits", () => {
		const dbPath = outdatedBank("@mnemopi-beam-failed-nested-");
		const db = openDatabase(dbPath);
		const peer = openDatabase(dbPath);
		try {
			db.run("BEGIN IMMEDIATE");
			db.run("INSERT INTO scratchpad (id, content) VALUES ('caller', 'kept')");
			recordStatements(db, sql => {
				if (CREATE_WM_AI.test(sql)) throw injectedFailure();
			});
			expect(() => initBeam(db)).toThrow("injected failure");
			db.run("COMMIT");
			expect(peer.query("SELECT content FROM scratchpad WHERE id = 'caller'").get()).toEqual({ content: "kept" });
			expect(triggerSql(peer, "wm_ai")).toContain("VALUES (new.id, new.content)");
			peer.run("INSERT INTO working_memory (id, content) VALUES ('m3', 'indexed')");
			expect(peer.query("SELECT content FROM fts_working WHERE id = 'm3'").get()).toEqual({ content: "indexed" });
		} finally {
			closeQuietly(peer);
			closeQuietly(db);
		}
	});
});

describe("openDatabase durability", () => {
	let dir: TempDir | undefined;

	afterEach(async () => {
		await dir?.remove();
		dir = undefined;
	});

	it("syncs a file bank's WAL at checkpoints, not on every commit (synchronous=NORMAL)", () => {
		dir = TempDir.createSync("@mnemopi-sync-normal-");
		const db = openDatabase(path.join(dir.path(), "mnemopi.db"));
		try {
			expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
			// 1 = NORMAL; SQLite's default is 2 (FULL), which syncs the WAL on every commit.
			expect(db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous).toBe(1);
		} finally {
			closeQuietly(db);
		}
	});

	it("leaves an in-memory database at SQLite's default sync, also when no path is given", () => {
		const db = new Database(":memory:");
		try {
			enablePragmas(db);
			expect(db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous).toBe(2);
		} finally {
			closeQuietly(db);
		}
	});
});
