/**
 * Review of the id table's round 2: two stores on one database, as two processes.
 * Each case orders two store operations with a row lock a third connection holds for a moment, as a slow
 * statement would, and then compares the id rows with the files the database holds.
 *
 * OMP_TEST_SQL_POSTGRES_URL names a throwaway PostgreSQL database; OMP_TEST_SQL_MYSQL_URL a MariaDB one.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;
const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;

const ID_A = "01a1f600-0000-7000-8000-00000000000a";
const ID_B = "01a1f600-0000-7000-8000-00000000000b";
const SUB = "01a1f601-0000-7000-8000-0000000000c1";
const SUB2 = "01a1f601-0000-7000-8000-0000000000c2";
const DIR = "/sessions/--project--";
const P = `${DIR}/2026-12-05T00-00-00-001Z_${ID_A}.jsonl`;
const STEM = P.slice(0, -".jsonl".length);
const OLD = `${STEM}/Old.jsonl`;
const NEW = `${STEM}/New.jsonl`;

const header = (id: string): string =>
	`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: "/project" })}\n`;
const turn = (text: string): string =>
	`${JSON.stringify({ type: "message", id: text.slice(0, 8), parentId: null, timestamp: "2026-12-05T00:00:01.000Z", message: { role: "user", content: text, timestamp: 1 } })}\n`;
const TITLE = serializeTitleSlot({ title: "Titled", source: "user", updatedAt: "2026-12-05T00:00:02.000Z" });

/** The id the header of `text` names, read without the store's code: the first line, or the second after a title slot. */
function headerId(text: string): string | undefined {
	const lines = text.split("\n");
	const parsed = (line: string | undefined): Record<string, unknown> | undefined => {
		try {
			const value: unknown = JSON.parse(line ?? "");
			return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
		} catch {
			return undefined;
		}
	};
	const at = parsed(lines[0])?.type === "title" ? 1 : 0;
	if (lines.length <= at + 1) return undefined;
	const entry = parsed(lines[at]);
	return entry?.type === "session" && typeof entry.id === "string" && entry.id ? entry.id.toLowerCase() : undefined;
}

type Row = [path: string, id: string];

/** The id rows the database holds, and the rows its stored files call for (each file read from its row and parts). */
async function rowsAndFiles(db: LeaseDb): Promise<{ rows: Row[]; files: Row[]; stored: Record<string, string> }> {
	const rows = (await db.sql(`SELECT path, session_id FROM ${db.table}_ids ORDER BY path`)).map((row): Row => [
		String(row.path),
		String(row.session_id),
	]);
	const files: Row[] = [];
	const stored: Record<string, string> = {};
	for (const path of await db.paths()) {
		const content = (await db.row(path))?.content ?? "";
		stored[path] = content;
		const id = headerId(content);
		if (id !== undefined) files.push([path, id]);
	}
	return { rows, files, stored };
}

/** Hold the row lock `query` takes, in a transaction of another connection, until the returned function runs. */
async function hold(db: LeaseDb, query: string, values: unknown[]): Promise<() => Promise<void>> {
	const locker = new SQL(db.dsn);
	const locked = Promise.withResolvers<void>();
	const unlock = Promise.withResolvers<void>();
	const held = locker.transaction(async transaction => {
		await transaction.unsafe(query, values);
		locked.resolve();
		await unlock.promise;
	});
	held.catch((err: unknown) => locked.reject(err));
	await locked.promise;
	return async () => {
		unlock.resolve();
		await held.catch(() => undefined);
		await locker.end();
	};
}

/** Wait until `count` statements on the fixture's tables wait for a lock. */
async function waiting(db: LeaseDb, count: number): Promise<void> {
	const query =
		db.adapter === "postgres"
			? `SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%${db.table}%' AND pid <> pg_backend_pid()`
			: `SELECT count(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE '%${db.table}%' AND ID <> CONNECTION_ID() AND (STATE LIKE '%lock%' OR STATE = 'Updating' OR STATE = 'Update' OR STATE = 'Sending data' OR STATE = 'Statistics')`;
	for (let i = 0; i < 400; i++) {
		const [row] = await db.sql(query);
		if (Number(row?.n) >= count) return;
		await Bun.sleep(10);
	}
	throw new Error(`no ${count} waiting statements on ${db.table}`);
}

const original = getAgentDir();
let dir: TempDir;
beforeEach(() => {
	dir = TempDir.createSync("@rv2-ids-races-");
	setAgentDir(dir.path());
});
afterEach(() => {
	setAgentDir(original);
	dir.removeSync();
});

describe("two stores on one database", () => {
	// F1. The directory delete's id statement takes every id row under the directory, with no look at the session
	// table. A file another store commits under the directory after the delete's session statement keeps its
	// session row and its parts (the parts statement beside it spares parts whose row it sees), and loses its id row.
	it.skipIf(!POSTGRES_URL)(
		"postgres: a file another store creates under a directory during its delete keeps its id row",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES_URL!);
			const deleter = await db.open({ claims: false });
			const creator = await db.open({ claims: false });
			await deleter.writeText(P, header(ID_A) + turn("parent"));
			await deleter.writeText(OLD, header(SUB) + turn("old subagent"));
			await creator.refresh();
			expect((await rowsAndFiles(db)).rows).toEqual([
				[P, ID_A],
				[OLD, SUB],
			]);
			// The delete stops at its delete of the session file's own id row, which follows its statements on the
			// session table and the parts, and comes before its delete of the id rows under the directory.
			const unlock = await hold(db, `SELECT path FROM ${db.table}_ids WHERE path = $1 FOR UPDATE`, [P]);
			const deleting = deleter.deleteSessionWithArtifacts(P);
			await waiting(db, 1);
			// Another process starts a subagent of the session: a new file under the directory.
			await creator.writeText(NEW, header(SUB2) + turn("new subagent"));
			await creator.drain();
			await unlock();
			await deleting;
			await deleter.drain();
			const { rows, files, stored } = await rowsAndFiles(db);
			console.log("F1_POSTGRES", JSON.stringify({ paths: Object.keys(stored), rows, files }));
			// The new file is stored whole.
			expect(stored[NEW]).toBe(header(SUB2) + turn("new subagent"));
			expect(await creator.readText(NEW)).toBe(header(SUB2) + turn("new subagent"));
			// So it has its id row, and an id lookup finds it.
			expect(rows).toEqual(files);
			expect((await creator.findPathsById(SUB2))?.map(entry => entry.path)).toEqual([NEW]);
		},
	);

	// The same on MariaDB, where the delete's lock of the directory's key range keeps the new file out until the
	// delete commits (REPEATABLE READ): whatever the order, the rows and the files agree.
	it.skipIf(!MYSQL_URL)("mysql: the same race leaves the rows and the files in step", async () => {
		await using db = await openLeaseDb("mysql", MYSQL_URL!);
		const deleter = await db.open({ claims: false });
		const creator = await db.open({ claims: false });
		await deleter.writeText(P, header(ID_A) + turn("parent"));
		await deleter.writeText(OLD, header(SUB) + turn("old subagent"));
		await creator.refresh();
		const unlock = await hold(db, `SELECT path FROM ${db.table}_ids WHERE path = ? FOR UPDATE`, [P]);
		const deleting = deleter.deleteSessionWithArtifacts(P);
		await Bun.sleep(300);
		const creating = creator.writeText(NEW, header(SUB2) + turn("new subagent"));
		await Bun.sleep(300);
		await unlock();
		await deleting;
		await creating.catch(() => undefined);
		await deleter.drain();
		await creator.drain().catch(() => undefined);
		const { rows, files, stored } = await rowsAndFiles(db);
		console.log("F1_MYSQL", JSON.stringify({ paths: Object.keys(stored), rows, files }));
		expect(rows).toEqual(files);
	});

	// The same on a MariaDB whose default level is READ COMMITTED, which takes no gap lock: the delete reads the id
	// rows under the directory after its session statements, and deletes each one it reads.
	it.skipIf(!MYSQL_URL)(
		"mysql at READ COMMITTED: a file another store creates under a directory during its delete keeps its id row",
		async () => {
			await using db = await openLeaseDb("mysql", MYSQL_URL!);
			const [before] = await db.sql("SELECT @@global.transaction_isolation AS level");
			await db.sql("SET GLOBAL TRANSACTION ISOLATION LEVEL READ COMMITTED");
			try {
				const deleter = await db.open({ claims: false });
				const creator = await db.open({ claims: false });
				await deleter.writeText(P, header(ID_A) + turn("parent"));
				await deleter.writeText(OLD, header(SUB) + turn("old subagent"));
				await creator.refresh();
				// The delete stops at its delete of the session file's own parts, after its statements on the directory.
				const unlock = await hold(db, `SELECT path FROM ${db.table}_parts WHERE path = ? FOR UPDATE`, [P]);
				const deleting = deleter.deleteSessionWithArtifacts(P);
				// A real lock wait of the server: no event tells this client that the delete reached it.
				await Bun.sleep(400);
				const creating = creator.writeText(NEW, header(SUB2) + turn("new subagent"));
				await Promise.race([creating, Bun.sleep(1500)]);
				await unlock();
				await deleting;
				await creating.catch(() => undefined);
				await deleter.drain();
				await creator.drain().catch(() => undefined);
				const { rows, files, stored } = await rowsAndFiles(db);
				console.log("F1_MYSQL_RC", JSON.stringify({ paths: Object.keys(stored), rows, files }));
				expect(rows).toEqual(files);
			} finally {
				await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${String(before?.level).replace("-", " ")}`);
			}
		},
	);

	it.skipIf(!MYSQL_URL)(
		"mysql at READ COMMITTED: racing a directory delete with a new file under it, no lock held, keeps rows and files in step",
		async () => {
			await using db = await openLeaseDb("mysql", MYSQL_URL!);
			const [before] = await db.sql("SELECT @@global.transaction_isolation AS level");
			await db.sql("SET GLOBAL TRANSACTION ISOLATION LEVEL READ COMMITTED");
			try {
				const deleter = await db.open({ claims: false });
				const creator = await db.open({ claims: false });
				const rounds = 400;
				let kept = 0;
				let outOfStep = 0;
				let first: unknown;
				for (let round = 0; round < rounds; round++) {
					const id = `01a1f6${String(round).padStart(2, "0").slice(-2)}-0000-7000-8000-${String(round).padStart(12, "0")}`;
					const sub = `01a1f7${String(round).padStart(2, "0").slice(-2)}-0000-7000-8000-${String(round).padStart(12, "0")}`;
					const session = `${DIR}/2026-12-05T00-00-00-001Z_${id}.jsonl`;
					const child = `${session.slice(0, -6)}/New.jsonl`;
					await deleter.writeText(session, header(id) + turn("parent"));
					await deleter.writeText(`${session.slice(0, -6)}/Old.jsonl`, header(ID_B) + turn("old"));
					const deleting = deleter.deleteSessionWithArtifacts(session).catch(() => undefined);
					await Bun.sleep(round % 5);
					await Promise.all([
						deleting,
						creator.writeText(child, header(sub) + turn("new")).catch(() => undefined),
					]);
					await creator.drain().catch(() => undefined);
					const [fileRow] = await db.sql(`SELECT path FROM ${db.table} WHERE path = @1`, [child]);
					const [idRow] = await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [child]);
					const content = (await db.row(child))?.content;
					if (fileRow) kept++;
					if (fileRow && content === header(sub) + turn("new") && !idRow) {
						outOfStep++;
						first ??= { round, child };
					}
					await creator.refresh();
					await deleter.refresh();
					if (fileRow) await creator.unlink(child).catch(() => undefined);
				}
				console.log("F1_MYSQL_RC_NATURAL", JSON.stringify({ rounds, kept, outOfStep, first }));
				expect(outOfStep).toBe(0);
			} finally {
				await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${String(before?.level).replace("-", " ")}`);
			}
		},
		180_000,
	);

	// F1 without a held lock: a delete of a session's directory races the start of a new file under it.
	it.skipIf(!POSTGRES_URL)(
		"postgres: racing a directory delete with a new file under it, no lock held, keeps rows and files in step",
		async () => {
			await using db = await openLeaseDb("postgres", POSTGRES_URL!);
			const deleter = await db.open({ claims: false });
			const creator = await db.open({ claims: false });
			const rounds = 400;
			let kept = 0;
			let outOfStep = 0;
			let first: unknown;
			for (let round = 0; round < rounds; round++) {
				const id = `01a1f6${String(round).padStart(2, "0").slice(-2)}-0000-7000-8000-${String(round).padStart(12, "0")}`;
				const sub = `01a1f7${String(round).padStart(2, "0").slice(-2)}-0000-7000-8000-${String(round).padStart(12, "0")}`;
				const session = `${DIR}/2026-12-05T00-00-00-001Z_${id}.jsonl`;
				const child = `${session.slice(0, -6)}/New.jsonl`;
				await deleter.writeText(session, header(id) + turn("parent"));
				await deleter.writeText(`${session.slice(0, -6)}/Old.jsonl`, header(ID_B) + turn("old"));
				const deleting = deleter.deleteSessionWithArtifacts(session);
				await Bun.sleep(round % 5);
				await Promise.all([deleting, creator.writeText(child, header(sub) + turn("new"))]);
				await creator.drain();
				const [fileRow] = await db.sql(`SELECT path FROM ${db.table} WHERE path = @1`, [child]);
				const [idRow] = await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [child]);
				const content = (await db.row(child))?.content;
				if (fileRow) kept++;
				if (fileRow && content === header(sub) + turn("new") && !idRow) {
					outOfStep++;
					first ??= { round, child, content: content.slice(0, 80) };
				}
				// The next round starts clean.
				await creator.refresh();
				if (fileRow) await creator.unlink(child);
			}
			console.log("F1_NATURAL", JSON.stringify({ rounds, kept, outOfStep, first }));
			expect(outOfStep).toBe(0);
		},
		120_000,
	);

	// F2. PostgreSQL's append statement counts the newlines of the bytes before the append from the snapshot the
	// statement took before it waited for the session row. A full write that commits while it waits changes those
	// bytes, and the count is then of bytes that are gone.
	for (const backend of [
		{ adapter: "postgres" as const, url: POSTGRES_URL, mark: "$1" },
		{ adapter: "mysql" as const, url: MYSQL_URL, mark: "?" },
	]) {
		it.skipIf(!backend.url)(
			`${backend.adapter}: an append that completes the header after a peer's full write left a title slot alone sets the row`,
			async () => {
				await using db = await openLeaseDb(backend.adapter, backend.url!);
				const writer = await db.open({ claims: false });
				const appender = await db.open({ claims: false });
				// One part at offset 0 that holds three newlines.
				await writer.writeText(P, TITLE + header(ID_A) + turn("first"));
				await appender.refresh();
				const unlock = await hold(db, `SELECT path FROM ${db.table} WHERE path = ${backend.mark} FOR UPDATE`, [P]);
				// The peer rewrites the file to a title slot alone (its header is to come) ...
				const rewriting = writer.writeText(P, TITLE);
				if (backend.adapter === "postgres") await waiting(db, 1);
				else await Bun.sleep(300);
				// ... and this store appends a header, which completes the file's header line.
				const appending = appender.openWriter(P);
				const appended = appending.append(header(ID_B));
				if (backend.adapter === "postgres") await waiting(db, 2);
				else await Bun.sleep(300);
				await unlock();
				await rewriting;
				await appended;
				await appending.close();
				await writer.drain();
				await appender.drain();
				const { rows, files, stored } = await rowsAndFiles(db);
				console.log(
					`F2_${backend.adapter.toUpperCase()}`,
					JSON.stringify({ stored: stored[P]?.length, rows, files }),
				);
				if (stored[P] === TITLE + header(ID_B)) expect(rows).toEqual([[P, ID_B]]);
				expect(rows).toEqual(files);
			},
		);
	}

	// F2's control: a store that claims sessions reads the size under the row lock before its append statement
	// starts, and refuses an append onto bytes it did not write, so its statement never counts a stale snapshot.
	it.skipIf(!POSTGRES_URL)("postgres: the same race with a store that claims sessions stays in step", async () => {
		await using db = await openLeaseDb("postgres", POSTGRES_URL!);
		const writer = await db.open({ claims: false });
		const appender = await db.open();
		await writer.writeText(P, TITLE + header(ID_A) + turn("first"));
		await appender.refresh();
		const unlock = await hold(db, `SELECT path FROM ${db.table} WHERE path = $1 FOR UPDATE`, [P]);
		const rewriting = writer.writeText(P, TITLE);
		await waiting(db, 1);
		const appending = appender.openWriter(P);
		let refused: unknown;
		const appended = appending.append(header(ID_B)).catch((err: unknown) => {
			refused = err;
		});
		await waiting(db, 2);
		await unlock();
		await rewriting;
		await appended;
		await appending.close().catch(() => undefined);
		await writer.drain();
		await appender.drain().catch(() => undefined);
		const { rows, files, stored } = await rowsAndFiles(db);
		console.log(
			"F2_POSTGRES_CLAIMS",
			JSON.stringify({
				refused: refused ? String(refused).slice(0, 90) : null,
				stored: stored[P]?.length,
				rows,
				files,
			}),
		);
		expect(rows).toEqual(files);
	});
});
