/**
 * Writers of another build for the `omp gc` rows about the store's write record: each inserts a session row with
 * no reference row (an older build records references by its own rule, and the `\u0062lob:sha256:` spelling these
 * rows use is one it does not read) inside a transaction it holds open, so a statement runs now and its commit
 * comes when the row says. PostgreSQL and MySQL hold it on a connection of this process; SQLite holds it in a
 * process of its own, since SQLite's busy wait blocks the thread that waits, and a writer on that thread could
 * not commit while this process waits for its lock.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SQL } from "bun";
import { spyOn } from "bun:test";
import { type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import * as sessionStorageConfig from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import type { LeaseDb } from "../session/sql-session-lease-fixture";
import { agedBlob, hashFor } from "./gc-blob-fixture";

const DAY_MS = 86_400_000;

/** A writer's transaction, open: its statement has run, and the commit waits for {@link HeldWrite.commit}. */
export interface HeldWrite {
	/** Commit `afterMs` from now; resolves once committed. */
	commit(afterMs?: number): Promise<void>;
}

export function sessionFile(root: string, name: string): string {
	return path.join(getSessionsDir(root), "--project--", `2026-12-05T00-00-00-000Z_${name}.jsonl`);
}

/** A transcript whose user message is `content`, its references spelled `\u0062lob:sha256:`. */
export function escapedTranscript(root: string, id: string, content: unknown): string {
	const text = `${[
		JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: root }),
		JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-05T00:00:01.000Z",
			message: { role: "user", content, timestamp: 1 },
		}),
	].join("\n")}\n`;
	return text.replaceAll("blob:sha256:", "\\u0062lob:sha256:");
}

export const image = (data: string): Array<{ type: string; data: string; mimeType: string }> => [
	{ type: "image", data, mimeType: "image/png" },
];

/** A blob the table (a row three days old) and this machine hold, and an aged orphan no transcript names. */
export async function blobPair(
	db: LeaseDb,
	root: string,
	label: string,
): Promise<{ hash: string; local: string; orphan: string }> {
	for (const name of [label, `orphan of ${label}`]) {
		await db.sql(
			`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (@1, @2, @3, @4, @5)`,
			[hashFor(name), Buffer.from(name), name.length, "image/png", Date.now() - 3 * DAY_MS],
		);
	}
	return {
		hash: hashFor(label),
		local: await agedBlob(root, label),
		orphan: await agedBlob(root, `orphan of ${label}`),
	};
}

/** A session row as an older build writes it (no reference row), stored `ageMs` ago. */
export async function directSession(db: LeaseDb, file: string, text: string, ageMs: number): Promise<void> {
	await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (@1, @2, @3, @4)`, [
		file,
		text,
		Date.now() - ageMs,
		Buffer.byteLength(text),
	]);
}

export async function referencedBy(db: LeaseDb, file: string): Promise<string[]> {
	return (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [file]))
		.map(row => String(row.sha256))
		.sort();
}

/** What a sweep left: its own report, and each copy of the named blob and of the orphan. */
export interface SweepOutcome {
	fromReferences: boolean | undefined;
	errors: string[] | undefined;
	namedLocal: boolean;
	namedTable: boolean;
	orphanLocal: boolean;
	orphanTable: boolean;
}

/** Both copies of the named blob kept, the orphan's deleted, no error: a marked sweep that saw the write. */
export const KEPT: SweepOutcome = {
	fromReferences: true,
	errors: [],
	namedLocal: true,
	namedTable: true,
	orphanLocal: false,
	orphanTable: false,
};

/** `omp gc --blobs --apply` (or `run`, its result), and what it left. */
export async function sweepOutcome(
	db: LeaseDb,
	root: string,
	label: string,
	pair: { local: string; orphan: string },
	run?: Promise<GcResult>,
): Promise<SweepOutcome> {
	const sweep = await (run ?? runGcCommand({ flags: { agentDir: root, blobs: true, apply: true } }));
	const held = (await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256));
	return {
		fromReferences: sweep.blobs?.fromReferences,
		errors: sweep.blobs?.errors,
		namedLocal: await Bun.file(pair.local).exists(),
		namedTable: held.includes(hashFor(label)),
		orphanLocal: await Bun.file(pair.orphan).exists(),
		orphanTable: held.includes(hashFor(`orphan of ${label}`)),
	};
}

/** The store `omp gc` resolves for `session.storage: sql`; restore the returned spy after the row. */
export function useStore(store: SqlSessionStorage): { mockRestore(): void } {
	return spyOn(sessionStorageConfig, "resolveSessionStorage").mockResolvedValue(store);
}

/** What the database recorded for `file`: `written_at` in milliseconds (SQLite, MySQL) or `xmin` (PostgreSQL). */
export async function recorded(db: LeaseDb, file: string): Promise<number | undefined> {
	const query = {
		sqlite: `SELECT written_at AS w FROM ${db.table} WHERE path = @1`,
		mysql: `SELECT CAST(UNIX_TIMESTAMP(written_at) * 1000 AS SIGNED) AS w FROM ${db.table} WHERE path = @1`,
		postgres: `SELECT CAST(CAST(xmin AS text) AS bigint) AS w FROM ${db.table} WHERE path = @1`,
	}[db.adapter];
	const [row] = await db.sql(query, [file]);
	return row?.w === undefined || row.w === null ? undefined : Number(row.w);
}

/** The SQLite writer process: BEGIN, INSERT, print "written"; on a stdin line N, COMMIT N ms later and print "committed". */
const SQLITE_WRITER = `
import { Database } from "bun:sqlite";
const [dbPath, table, file, text, mtime] = process.argv.slice(2);
const db = new Database(dbPath);
db.exec("PRAGMA busy_timeout = 5000");
db.exec("BEGIN");
db.prepare(\`INSERT INTO \${table} (path, content, mtime_ms, byte_len) VALUES (?, ?, ?, ?)\`).run(file, text, Number(mtime), Buffer.byteLength(text));
console.log("written");
for await (const line of console) {
	await Bun.sleep(Number(line.trim()));
	db.exec("COMMIT");
	console.log("committed");
	break;
}
db.close();
`;

/** Insert `file` as a writer of another build, in a transaction held open until {@link HeldWrite.commit}. */
export async function heldWrite(db: LeaseDb, root: string, file: string, text: string): Promise<HeldWrite> {
	const mtimeMs = Date.now();
	if (db.adapter === "sqlite") {
		const script = path.join(root, `held-writer-${Bun.randomUUIDv7()}.ts`);
		await fs.writeFile(script, SQLITE_WRITER);
		const proc = Bun.spawn(
			[process.execPath, script, db.dsn.replace(/^sqlite:\/\//, ""), db.table, file, text, String(mtimeMs)],
			{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		const reader = proc.stdout.getReader();
		const decoder = new TextDecoder();
		let out = "";
		const readUntil = async (word: string): Promise<void> => {
			while (!out.includes(word)) {
				const { value, done } = await reader.read();
				if (done)
					throw new Error(`the writer ended before "${word}": ${out} ${await new Response(proc.stderr).text()}`);
				out += decoder.decode(value);
			}
		};
		await readUntil("written");
		return {
			async commit(afterMs = 0) {
				proc.stdin.write(`${afterMs}\n`);
				proc.stdin.flush();
				await readUntil("committed");
				await proc.exited;
			},
		};
	}
	const client = new SQL(db.dsn, { max: 1 });
	const ph = (i: number): string => (db.adapter === "postgres" ? `$${i}` : "?");
	const written = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const done = client.begin(async tx => {
		await tx.unsafe(
			`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)})`,
			[file, text, mtimeMs, Buffer.byteLength(text)],
		);
		written.resolve();
		await release.promise;
	});
	done.catch((error: unknown) => written.reject(error));
	await written.promise;
	return {
		async commit(afterMs = 0) {
			if (afterMs > 0) await Bun.sleep(afterMs);
			release.resolve();
			try {
				await done;
			} finally {
				await client.end();
			}
		},
	};
}

/** One trigger of the session table, as `information_schema.triggers` reports it on the MySQL family. */
export interface WriteTrigger {
	name: string;
	/** `BEFORE` or `AFTER`. */
	timing: string;
	/** `INSERT`, `UPDATE` or `DELETE`. */
	event: string;
	/** The body the server stored, such as `SET NEW.written_at = SYSDATE(6)`. */
	statement: string;
}

/** The triggers the MySQL-family session table carries now: what the server runs when a session row is written. */
export async function writeTriggers(db: LeaseDb): Promise<WriteTrigger[]> {
	const rows = await db.sql(
		"SELECT TRIGGER_NAME AS trigger_name, ACTION_TIMING AS action_timing, " +
			"EVENT_MANIPULATION AS event_manipulation, ACTION_STATEMENT AS action_statement " +
			"FROM information_schema.triggers WHERE TRIGGER_SCHEMA = DATABASE() " +
			"AND EVENT_OBJECT_TABLE = @1 ORDER BY TRIGGER_NAME",
		[db.table],
	);
	return rows.map(row => ({
		name: String(row.trigger_name),
		timing: String(row.action_timing),
		event: String(row.event_manipulation),
		statement: String(row.action_statement),
	}));
}

/**
 * Set the MySQL-family database's record of the write of `file` to `atMs`, without the ageing write itself being
 * recorded: the triggers the table carries are read, dropped, the row aged, and exactly those triggers created
 * again from what `information_schema` reported. A build whose store installs no such trigger drops and creates
 * none, so this is the same ageing write whatever build wrote the row; it never installs a trigger of its own,
 * which would give a build a write record it does not have.
 */
export async function ageWriteRecord(db: LeaseDb, file: string, atMs: number): Promise<void> {
	if (db.adapter !== "mysql") throw new Error(`ageWriteRecord serves MySQL and MariaDB, not ${db.adapter}`);
	await withoutWriteTriggers(db, async () => {
		await db.sql(`UPDATE ${db.table} SET written_at = FROM_UNIXTIME(@1 / 1000) WHERE path = @2`, [atMs, file]);
	});
}

/**
 * Run `work` with the MySQL-family session table's triggers taken off, and put back exactly those the table
 * carried, read from `information_schema`. On another engine it runs `work` as it stands. A build whose store
 * installs no trigger drops and creates none, so a fixture that writes through this helper writes the same way on
 * every build: it never gives a table a write record the build under test does not install.
 */
export async function withoutWriteTriggers(db: LeaseDb, work: () => Promise<void>): Promise<void> {
	if (db.adapter !== "mysql") {
		await work();
		return;
	}
	const triggers = await writeTriggers(db);
	for (const trigger of triggers) await db.sql(`DROP TRIGGER ${trigger.name}`);
	try {
		await work();
	} finally {
		for (const trigger of triggers) {
			await db.sql(
				`CREATE TRIGGER ${trigger.name} ${trigger.timing} ${trigger.event} ON ${db.table} ` +
					`FOR EACH ROW ${trigger.statement}`,
			);
		}
	}
}
