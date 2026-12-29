/**
 * `openSqliteReadOnly` reads a WAL-mode SQLite file that has no WAL file as immutable: without a lock. That is
 * safe only while the file stays as it was, so a statement after a writer changed it fails.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteReadOnly } from "@oh-my-pi/pi-coding-agent/session/sqlite-read-only";

let root: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sqlite-read-only-"));
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

test("a SQLite file read as immutable fails the statement after a writer changed it", async () => {
	const file = path.join(root, "changed.db");
	const setup = new Database(file, { create: true, readwrite: true });
	setup.run("PRAGMA journal_mode=WAL");
	setup.run("CREATE TABLE t (a INTEGER)");
	setup.run("INSERT INTO t VALUES (1)");
	setup.close();
	expect(await fs.readdir(root)).toEqual(["changed.db"]);
	const reader = openSqliteReadOnly(file);
	try {
		const first = await reader.unsafe("SELECT count(*) AS n FROM t");
		// A writer opens the file, writes, and checkpoints into it as it closes.
		const writer = new Database(file, { readwrite: true });
		writer.run("INSERT INTO t VALUES (2)");
		writer.close();
		const second = await reader.unsafe("SELECT count(*) AS n FROM t").then(
			rows => rows,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect({ first, second }).toEqual({
			first: [{ n: 1 }],
			second: `${file} changed while it was read without a lock (it has no WAL file, so it is read as immutable): a writer started meanwhile. Nothing was written; run the dry run again once no session writes the database.`,
		});
	} finally {
		await reader.end?.();
	}
});
