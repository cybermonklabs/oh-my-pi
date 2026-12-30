/**
 * Guard. A checked title update on MySQL (`expectedSize` and `sessionId` on a store that claims sessions) reads the
 * stored header with a plain read before its update (`#checkSameSession`), which at REPEATABLE READ fixes the
 * transaction's snapshot. When the update then matches the row but changes nothing (MySQL reports `affectedRows: 0`),
 * the read after it must still find the row holding every value the update set, and the update must succeed rather
 * than fail with ENOENT as if the session were gone.
 *
 * That read is the row the update matched only because the transaction holds the session row's lock from its size
 * read (`FOR UPDATE`) on, which every writer of the row takes first: the header read, and the snapshot it fixes, come
 * after it. The second guard holds that lock to account on MySQL and PostgreSQL: while the header read runs, another
 * client's attempt to lock the row at once (`FOR UPDATE NOWAIT`) is refused.
 */
import { describe, expect, it } from "bun:test";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { reserveWrapped } from "./sql-session-lease-fixture";

const MYSQL_URL = process.env.OMP_TEST_SQL_MYSQL_URL;
const POSTGRES_URL = process.env.OMP_TEST_SQL_POSTGRES_URL;

/**
 * `client`, except that the transaction's first title update runs twice in a row on the same transaction: the second
 * run matches the row the first set and changes nothing. Records what the second run reported and the statements the
 * transaction ran after it.
 */
function twiceRunTitleUpdate(client: SqlSessionStorageClient) {
	const seen = { secondAffectedRows: undefined as number | undefined, after: [] as string[] };
	let due = true;
	const exec = async (executor: SqlSessionStorageTransaction, query: string, values: unknown[] = []) => {
		if (!due) {
			if (seen.secondAffectedRows !== undefined) seen.after.push(query);
			return executor.unsafe(query, values);
		}
		if (!/^UPDATE \S+ SET title = /.test(query)) return executor.unsafe(query, values);
		due = false;
		await executor.unsafe(query, values);
		const second = (await executor.unsafe(query, values)) as SqlSessionStorageResult;
		seen.secondAffectedRows = second.affectedRows;
		return second;
	};
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		unsafe: (query, values) => exec(client, query, values),
		transaction: callback =>
			client.transaction(transaction => callback({ unsafe: (query, values) => exec(transaction, query, values) })),
		end: () => client.end?.() ?? Promise.resolve(),
	};
	return { client: wrapped, seen };
}

describe.skipIf(!MYSQL_URL)("a checked title update on MySQL whose update matches the row and changes nothing", () => {
	it("stores the title, and reads the row back after the update", async () => {
		const table = `omp_title_same_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
		const sql = new SQL(MYSQL_URL ?? "");
		const { client, seen } = twiceRunTitleUpdate(sql);
		const storage = await SqlSessionStorage.create({ client, table, adapter: "mysql", claims: true });
		try {
			const sessionId = "01a2ba26-b132-7090-ab16-03bcfba4cc07";
			const path = "/sessions/p/same-checked.jsonl";
			const text = `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "t0", cwd: "/p" })}\n`;
			await storage.writeText(path, text);
			const expectedSize = Buffer.byteLength(text, "utf8");

			const outcome = await storage
				.updateSessionTitle(path, { title: "New", source: "user", updatedAt: "t2" }, { expectedSize, sessionId })
				.then(
					() => "stored",
					(error: unknown) => (error instanceof Error && "code" in error ? String(error.code) : String(error)),
				);
			const [row] = (await sql.unsafe(`SELECT title, title_source, title_updated_at FROM ${table} WHERE path = ?`, [
				path,
			])) as Array<{ title: string; title_source: string; title_updated_at: string }>;

			expect({
				outcome,
				secondAffectedRows: seen.secondAffectedRows,
				readBack: seen.after.some(query =>
					query.startsWith("SELECT title, title_source, title_updated_at, mtime_ms FROM "),
				),
				row: row && { ...row },
			}).toEqual({
				outcome: "stored",
				secondAffectedRows: 0,
				readBack: true,
				row: { title: "New", title_source: "user", title_updated_at: "t2" },
			});
		} finally {
			await storage.drain().catch(() => {});
			await dropSessionStoreTables(sql, table);
			await sql.end();
		}
	}, 60_000);
});

/**
 * `client`, except that once `arm()` is called and a transaction (on PostgreSQL, a reserved connection) has then read
 * the session row's size, its next header read (`#checkSameSession`) is followed by another client's attempt, in a
 * transaction of its own on its own connection, to lock the session row at once (`lockRow`, `FOR UPDATE NOWAIT`).
 * Records whether that header read ran, and what the other client's attempt met: `granted`, `refused` (PostgreSQL's
 * `lock_not_available`, SQLSTATE 55P03, or MySQL's `ER_LOCK_NOWAIT`, errno 3572), or the error it failed with
 * otherwise.
 */
function competingLockAtHeaderRead(client: SqlSessionStorageClient, url: string, lockRow: string) {
	const seen = { headerReadAfterSizeRead: false, competitor: "not tried" };
	let armed = false;
	let sizeRead = false;
	const exec = async (executor: SqlSessionStorageTransaction, query: string, values: unknown[] = []) => {
		if (!armed) return executor.unsafe(query, values);
		if (/^SELECT byte_len FROM \S+ WHERE path = /.test(query)) sizeRead = true;
		const result = await executor.unsafe(query, values);
		if (!sizeRead || seen.headerReadAfterSizeRead || !/^SELECT 0 AS kind\b/.test(query)) return result;
		seen.headerReadAfterSizeRead = true;
		const other = new SQL(url);
		try {
			await other.transaction(async transaction => {
				await transaction.unsafe(lockRow);
			});
			seen.competitor = "granted";
		} catch (error) {
			const errno = error instanceof Error && "errno" in error ? error.errno : undefined;
			seen.competitor = errno === "55P03" || errno === 3572 ? "refused" : String(error);
		} finally {
			await other.end();
		}
		return result;
	};
	const wrapped: SqlSessionStorageClient = {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback =>
			client.transaction(transaction => callback({ unsafe: (query, values) => exec(transaction, query, values) })),
		// PostgreSQL: the store sends every statement of a transaction on a reserved connection.
		...reserveWrapped(client, connection => ({ unsafe: (query, values) => exec(connection, query, values) })),
		end: () => client.end?.() ?? Promise.resolve(),
	};
	return {
		client: wrapped,
		seen,
		arm: () => {
			armed = true;
		},
	};
}

for (const { adapter, url, placeholder } of [
	{ adapter: "mysql" as const, url: MYSQL_URL, placeholder: "?" },
	{ adapter: "postgres" as const, url: POSTGRES_URL, placeholder: "$1" },
]) {
	describe.skipIf(!url)(`a checked title update on ${adapter}`, () => {
		it("holds the session row's lock from its size read through its header read", async () => {
			const table = `omp_title_lock_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
			const sql = new SQL(url ?? "");
			const path = "/sessions/p/lock-checked.jsonl";
			const { client, seen, arm } = competingLockAtHeaderRead(
				sql,
				url ?? "",
				`SELECT byte_len FROM ${table} WHERE path = '${path}' FOR UPDATE NOWAIT`,
			);
			const storage = await SqlSessionStorage.create({ client, table, adapter, claims: true });
			try {
				const sessionId = "01a2ba26-b132-7090-ab16-03bcfba4cc08";
				const text = `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "t0", cwd: "/p" })}\n`;
				await storage.writeText(path, text);
				const expectedSize = Buffer.byteLength(text, "utf8");

				arm();
				const outcome = await storage
					.updateSessionTitle(path, { title: "New", source: "user", updatedAt: "t2" }, { expectedSize, sessionId })
					.then(
						() => "stored",
						(error: unknown) => (error instanceof Error && "code" in error ? String(error.code) : String(error)),
					);
				const [row] = (await sql.unsafe(`SELECT title FROM ${table} WHERE path = ${placeholder}`, [
					path,
				])) as Array<{
					title: string;
				}>;

				expect({ ...seen, outcome, title: row?.title }).toEqual({
					headerReadAfterSizeRead: true,
					competitor: "refused",
					outcome: "stored",
					title: "New",
				});
			} finally {
				await storage.drain().catch(() => {});
				await dropSessionStoreTables(sql, table);
				await sql.end();
			}
		}, 60_000);
	});
}
