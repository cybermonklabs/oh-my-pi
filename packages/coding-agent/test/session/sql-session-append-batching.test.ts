/**
 * SQL session storage sends each `append` call as one request, in a transaction of its own, so that each call's
 * retry handle binds its own lines: the calls a path queues behind one in flight run after it, one at a time, in the
 * order queued. The session manager joins the entries that wait behind its call in flight into one call
 * (sql-session-manager-append-join.test.ts). A call's lines (the manager's chunk) are one request: they commit
 * together or not at all, as parts of at most 1 MiB on MySQL, MariaDB and SQLite (one part a call on PostgreSQL), with
 * no string past 16 MiB. A call queued behind one refused before its COMMIT is not sent. A call whose COMMIT answer
 * is lost is settled by its receipt (`replayed`) and never sent again.
 *
 * Runs on SQLite always, on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names
 * a throwaway database, and on MySQL when `OMP_TEST_SQL_MYSQL_URL` does.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	SessionWriteConflictError,
	SessionWriteNotSentError,
	statReconciled,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, transcript } from "./sql-session-lease-fixture";
import { TestClient, type TransactionRecord } from "./sql-transaction-recorder";

const MiB = 1024 * 1024;
/** The largest part SQL storage stores for an append on MySQL, MariaDB and SQLite. */
const PART_BYTES = MiB;
/** No statement text or bound value may reach past this. */
const STRING_BOUND = 16 * MiB;
const ID = "5f0c9a3e-7b21-4d8e-9c64-2a1b3d4e5f60";
const TIMESTAMP = "2026-11-23T00:00:00.000Z";
const TIMEOUT = 120_000;

/** A transcript line: a user message with `text`. */
function message(id: string, text: string): string {
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: TIMESTAMP, message: { role: "user", content: text, timestamp: 0 } })}\n`;
}

/** Whether `record` wrote parts of a session: an append, a batch, or a full write. */
function writesParts(db: LeaseDb, record: TransactionRecord): boolean {
	const insert = new RegExp(`\\bINSERT INTO \\S*\\b${db.table}_parts\\b`);
	return record.statements.some(statement => insert.test(statement));
}

/** Whether `record` read or wrote the session table or its parts, not only the lease table. */
function touchesSession(db: LeaseDb, record: TransactionRecord): boolean {
	const table = new RegExp(`\\b${db.table}(?:_parts)?\\b`);
	return record.statements.some(statement => table.test(statement));
}

/** Which of the lines `ids` names (see {@link message}) `record` bound: whole, or a part that holds its start. */
function carried(record: TransactionRecord, ids: readonly string[]): string[] {
	return ids.filter(id =>
		record.values.some(value => typeof value === "string" && value.includes(`"id":${JSON.stringify(id)}`)),
	);
}

/** Hold the next transaction that writes parts just before its COMMIT; `reached` resolves once it waits there. */
function holdNextPartWrite(db: LeaseDb, client: TestClient): { reached: Promise<void>; release: () => void } {
	const gate = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	let armed = true;
	client.beforeCommit = async record => {
		if (!armed || !writesParts(db, record)) return;
		armed = false;
		reached.resolve();
		await gate.promise;
	};
	return { reached: reached.promise, release: () => gate.resolve() };
}

/**
 * `client` counting the store's transactions open at once: `BEGIN`/`START TRANSACTION` to `COMMIT`/`ROLLBACK` on a
 * reserved connection or on SQLite's one connection, and each `transaction()`. Each connection is open or not, so a
 * transaction ends once: at a `COMMIT` or `ROLLBACK` that succeeds, or when the store releases or closes the
 * connection (a failed `COMMIT` and the `ROLLBACK` after it end one transaction). One query can be a whole transaction:
 * a PostgreSQL heartbeat sends its opening, its work and `COMMIT` as one. A statement can end with a comment: a MySQL
 * or MariaDB claim attempt adds its token to each statement it sends, its `COMMIT` too.
 */
function countingOpen(client: SqlSessionStorageClient, count: { open: number; most: number }): SqlSessionStorageClient {
	const open = new Set<object>();
	const begun = (connection: object): void => {
		if (open.has(connection)) return;
		open.add(connection);
		count.open++;
		count.most = Math.max(count.most, count.open);
	};
	const ended = (connection: object): void => {
		if (open.delete(connection)) count.open--;
	};
	const unsafe =
		(executor: Pick<SqlSessionStorageClient, "unsafe">): SqlSessionStorageClient["unsafe"] =>
		async (query, values) => {
			const statement = query.replace(/\s*\/\*.*?\*\/\s*$/s, "").trim();
			if (/^(?:BEGIN|START\s+TRANSACTION)\b/i.test(statement)) begun(executor);
			const result = await executor.unsafe(query, values);
			if (/(?:^|;)\s*(?:COMMIT|ROLLBACK)\s*;?$/i.test(statement)) ended(executor);
			return result;
		};
	return {
		options: client.options,
		unsafe: unsafe(client),
		transaction: async callback => {
			const transaction = {};
			begun(transaction);
			try {
				return await client.transaction(callback);
			} finally {
				ended(transaction);
			}
		},
		reserve: client.reserve
			? async () => {
					const connection = await client.reserve!();
					return {
						...connection,
						unsafe: unsafe(connection),
						release: () => {
							ended(connection);
							return connection.release();
						},
						close: () => {
							ended(connection);
							return connection.close();
						},
					};
				}
			: undefined,
		end: () => client.end?.() ?? Promise.resolve(),
	};
}

/**
 * A claimed session through `client`, with its header written. With `count`, the store runs no heartbeat while the
 * row runs (`STILL`), so the transactions counted are the row's own.
 */
async function openSession(
	db: LeaseDb,
	client: TestClient,
	count?: { open: number; most: number },
): Promise<{ storage: SqlSessionStorage; file: string; header: string; release: () => void }> {
	const storage = await db.open({
		...(count ? { lease: STILL } : {}),
		wrap: inner => (count ? countingOpen(client.wrap(inner), count) : client.wrap(inner)),
	});
	const file = path.join(db.dir.path(), "sessions", "-project-", `2026-11-23T00-00-00-000Z_${ID}.jsonl`);
	const release = await storage.acquireSessionClaim?.(ID, file);
	if (!release) throw new Error("the store did not claim the session");
	const header = transcript(ID, "batched appends");
	await storage.writeText(file, header);
	return { storage, file, header, release };
}

/** The byte length of each stored part of `file`. */
async function partBytes(db: LeaseDb, file: string): Promise<number[]> {
	const parts = await db.sql(`SELECT content FROM ${db.table}_parts WHERE path = @1 ORDER BY start_offset`, [file]);
	return parts.map(part => Buffer.byteLength(String(part.content)));
}

/**
 * Append, as another writer that claims nothing (an older omp) does: grow the
 * row and add a part, through the fixture's own client, outside the store.
 */
async function foreignAppend(db: LeaseDb, file: string, line: string): Promise<void> {
	const [row] = await db.sql(`SELECT byte_len FROM ${db.table} WHERE path = @1`, [file]);
	await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, @2, @3)`, [
		file,
		Number(row?.byte_len),
		line,
	]);
	await db.sql(`UPDATE ${db.table} SET byte_len = byte_len + @1 WHERE path = @2`, [Buffer.byteLength(line), file]);
}

/** What `promise` settled as: fulfilled, or the error it rejected with. */
function outcome(promise: Promise<unknown>): Promise<{ ok: true } | { error: unknown }> {
	return promise.then(
		() => ({ ok: true }) as const,
		(error: unknown) => ({ error }),
	);
}

function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`SQL session storage appends a path's queued calls (${adapter})`, () => {
		it(
			"appends each queued call in a transaction of its own, one at a time, in the order queued",
			async () => {
				// If this regresses, a busy session's queued appends run at once and outrun the connection pool, or
				// land out of order; or an append stores a part, or builds a string, as long as everything it carries.
				// Each call is its own request: the store joins no calls.
				await using db = await openLeaseDb(adapter, url ?? "");
				const client = new TestClient();
				const count = { open: 0, most: 0 };
				const { storage, file, header, release } = await openSession(db, client, count);
				try {
					const writer = storage.openWriter(file);
					const mark = client.transactions.length;
					const commits = () =>
						client.transactions.slice(mark).filter(record => record.committed && writesParts(db, record)).length;
					const held = holdNextPartWrite(db, client);
					const first = message("first", "the line in flight");
					const settledAt: number[] = [];
					const appends = [writer.append(first).then(() => settledAt.push(commits()))];
					await held.reached;
					// Queued while the first line's transaction runs: about 17 MiB of ~100 KiB lines of one-,
					// three- and four-byte characters, and in the middle one of 3 MiB, longer than a part.
					const long = message("long", "€😀".repeat(Math.ceil((3 * MiB) / 7)));
					const queued: string[] = [];
					for (let n = 0; n < 170; n++) {
						if (n === 85) queued.push(long);
						queued.push(message(`m${n}`, `${n} ${"a€😀b".repeat(11_000 + n)}`));
					}
					count.most = count.open;
					for (const line of queued) appends.push(writer.append(line).then(() => settledAt.push(commits())));
					held.release();
					await Promise.all(appends);
					await writer.close();

					const parts = await partBytes(db, file);
					expect({
						commits: commits(),
						settledAt,
						openAtOnce: count.most,
						largestPart: Math.max(...parts),
						longestString: client.longest.bytes <= STRING_BOUND ? "bounded" : client.longest.what,
					}).toEqual({
						// The first line, then each queued call in a transaction of its own, in the order queued.
						commits: 1 + queued.length,
						settledAt: [1, ...queued.map((_, n) => n + 2)],
						openAtOnce: 1,
						// MySQL, MariaDB and SQLite cut a line into parts of at most 1 MiB; PostgreSQL stores an append
						// as one part, bound in its one statement.
						largestPart: adapter === "postgres" ? Buffer.byteLength(long) : PART_BYTES,
						longestString: "bounded",
					});
					const body = header + first + queued.join("");
					expect(Buffer.byteLength(body)).toBeGreaterThan(STRING_BOUND);
					const reader = await db.open({ claims: false });
					const read = await reader.readText(file);
					expect({ bytes: Buffer.byteLength(read), sha256: sha256(read) }).toEqual({
						bytes: Buffer.byteLength(body),
						sha256: sha256(body),
					});
					expect(storage.statSync(file).size).toBe(Buffer.byteLength(body));
				} finally {
					release();
				}
			},
			TIMEOUT,
		);

		it(
			"records the store's fenced append as one committed transaction, whatever statement opens it",
			async () => {
				// Every row here counts the transactions the recorder saw. A recorder that misses the opening the store
				// sends records no transaction for that write: a fenced write on MySQL opens its reserved connection
				// with START TRANSACTION, not BEGIN, and a row that counts commits would then see none.
				await using db = await openLeaseDb(adapter, url ?? "");
				const client = new TestClient();
				const { storage, file, release } = await openSession(db, client);
				try {
					const mark = client.transactions.length;
					const writer = storage.openWriter(file);
					await writer.append(message("recorded", "one line"));
					await writer.close();
					expect(
						client.transactions
							.slice(mark)
							.filter(record => writesParts(db, record))
							.map(record => ({ committed: record.committed, carried: carried(record, ["recorded"]) })),
					).toEqual([{ committed: true, carried: ["recorded"] }]);
				} finally {
					release();
				}
			},
			TIMEOUT,
		);

		it(
			"refuses a queued call whose size check fails and sends no call queued behind it",
			async () => {
				// If this regresses, a line lands behind a size check that refused the line before it, mixing this
				// session's lines into another writer's.
				await using db = await openLeaseDb(adapter, url ?? "");
				const client = new TestClient();
				const { storage, file, header, release } = await openSession(db, client);
				try {
					const writer = storage.openWriter(file);
					const mark = client.transactions.length;
					const lines = {
						zero: message("zero", "the line in flight"),
						one: message("one", "first queued line"),
						two: message("two", "second queued line"),
						three: message("three", "third queued line"),
					};
					const foreign = message("foreign", "a line another writer appended");
					const held = holdNextPartWrite(db, client);
					const zero = writer.append(lines.zero);
					await held.reached;
					// Once the first queued line committed, another writer appends: the second line's size check, and so
					// the second line, fails.
					client.afterCommit = async record => {
						if (!record.values.includes(lines.one)) return;
						client.afterCommit = undefined;
						await foreignAppend(db, file, foreign);
					};
					const queued = [lines.one, lines.two, lines.three].map(line => outcome(writer.append(line)));
					held.release();
					await zero;
					const [one, two, three] = await Promise.all(queued);

					const conflict = two && "error" in two ? two.error : undefined;
					const notSent = three && "error" in three ? three.error : undefined;
					expect({
						one,
						two: conflict instanceof SessionWriteConflictError,
						// Not sent: its frame holds the refused line before it; the refusal is its cause.
						three: notSent instanceof SessionWriteNotSentError && notSent.cause === conflict,
						writerError: writer.getError() === conflict,
					}).toEqual({ one: { ok: true }, two: true, three: true, writerError: true });
					expect(
						client.transactions
							.slice(mark)
							.filter(record => touchesSession(db, record))
							.map(record => ({ committed: record.committed, lines: carried(record, Object.keys(lines)) })),
					).toEqual([
						{ committed: true, lines: ["zero"] },
						{ committed: true, lines: ["one"] },
						// Refused at its size check, so the third line sends nothing. On MySQL and SQLite the check comes
						// before the line is bound; on PostgreSQL it is in the statement that carries the line.
						{ committed: false, lines: adapter === "postgres" ? ["two"] : [] },
					]);
					const stored = header + lines.zero + lines.one + foreign;
					expect({ row: await db.row(file), indexed: storage.statSync(file).size }).toEqual({
						row: { content: stored, byteLen: Buffer.byteLength(stored), title: null },
						// The index ends where failed appends leave it: after the last line this store stored.
						indexed: Buffer.byteLength(header + lines.zero + lines.one),
					});
				} finally {
					release();
					await storage.drain().catch(() => undefined);
				}
			},
			TIMEOUT,
		);

		it(
			"fails a call whose statement fails before its COMMIT as a whole, runs none of its lines again, and sends no call queued behind it",
			async () => {
				// If this regresses, one failed statement lands some of a call's lines, or runs them again one by one
				// (a call is one request, which only `void` splits); or a call queued behind it lands
				// after the gap.
				await using db = await openLeaseDb(adapter, url ?? "");
				const client = new TestClient();
				const { storage, file, header, release } = await openSession(db, client);
				try {
					const writer = storage.openWriter(file);
					const mark = client.transactions.length;
					const lines = {
						zero: message("zero", "the line in flight"),
						one: message("one", "first line of the call"),
						two: message("two", "second line of the call"),
						three: message("three", "third line of the call"),
						four: message("four", "a call of its own"),
					};
					const held = holdNextPartWrite(db, client);
					const zero = writer.append(lines.zero);
					await held.reached;
					// The statement that carries the call's lines fails, unsent (on MySQL and SQLite its part insert,
					// after its row grew; on PostgreSQL its one statement): the transaction rolls back.
					const call = lines.one + lines.two + lines.three;
					const timeout = new Error("canceling statement due to statement timeout");
					client.beforeStatement = (_query, values) => {
						if (!values.includes(call)) return;
						client.beforeStatement = undefined;
						throw timeout;
					};
					const batch = outcome(writer.append(call));
					const four = outcome(writer.append(lines.four));
					held.release();
					await zero;
					const [failed, after] = await Promise.all([batch, four]);

					const notSent = "error" in after ? after.error : undefined;
					expect({
						// Thrown as it is: an attempt that never handed its COMMIT over (sql-session-storage.ts #journal).
						failed,
						four: notSent instanceof SessionWriteNotSentError && notSent.cause === timeout,
					}).toEqual({ failed: { error: timeout }, four: true });
					expect(
						client.transactions
							.slice(mark)
							.filter(record => touchesSession(db, record))
							.map(record => ({ committed: record.committed, lines: carried(record, Object.keys(lines)) })),
					).toEqual([
						{ committed: true, lines: ["zero"] },
						{ committed: false, lines: ["one", "two", "three"] },
					]);
					const stored = header + lines.zero;
					expect({ row: await db.row(file), indexed: storage.statSync(file).size }).toEqual({
						row: { content: stored, byteLen: Buffer.byteLength(stored), title: null },
						indexed: Buffer.byteLength(stored),
					});
				} finally {
					release();
					await storage.drain().catch(() => undefined);
				}
			},
			TIMEOUT,
		);

		it(
			"settles a call whose COMMIT answer is lost by its receipt and sends none of its lines again",
			async () => {
				// If this regresses, a call whose connection dropped as it committed is sent again, and a store that
				// does not check sizes appends its lines twice; or such a call stores a part past 1 MiB.
				await using db = await openLeaseDb(adapter, url ?? "");
				const client = new TestClient();
				const { storage, file, header, release } = await openSession(db, client);
				try {
					const writer = storage.openWriter(file);
					const mark = client.transactions.length;
					const lines = {
						zero: message("zero", "the line in flight"),
						one: message("one", "first line of the call"),
						two: message("two", `a line longer than a part ${"€😀".repeat(Math.ceil((2.5 * MiB) / 7))}`),
						three: message("three", "third line of the call"),
					};
					const held = holdNextPartWrite(db, client);
					const zero = writer.append(lines.zero);
					await held.reached;
					// The call's COMMIT lands, and then its connection is lost: the store cannot tell it landed.
					const commitLost = new Error("Connection closed after COMMIT was sent");
					client.afterCommit = async record => {
						if (!carried(record, ["three"]).length) return;
						client.afterCommit = undefined;
						throw commitLost;
					};
					const call = outcome(writer.append(lines.one + lines.two + lines.three));
					held.release();
					await zero;

					// The settle at once reads the call's receipt, `done`: the call answers `replayed`.
					expect(await call).toEqual({ ok: true });
					const stored = header + lines.zero + lines.one + lines.two + lines.three;
					const parts = await partBytes(db, file);
					const row = await db.row(file);
					expect({
						// No transaction after the call's carries its lines: the settle only reads its receipt.
						transactions: client.transactions
							.slice(mark)
							.filter(record => writesParts(db, record))
							.map(record => ({ committed: record.committed, lines: carried(record, Object.keys(lines)) })),
						writerError: writer.getError(),
						stored: row?.content === stored,
						byteLen: row?.byteLen,
						largestPart: Math.max(...parts),
						// The index holds no size from the attempt until a read started after the settle confirms it.
						indexed: (() => {
							try {
								return storage.statSync(file).size;
							} catch (err) {
								return err instanceof Error ? err.name : err;
							}
						})(),
						reconciled: (await statReconciled(storage, file)).size,
					}).toEqual({
						transactions: [
							{ committed: true, lines: ["zero"] },
							{ committed: true, lines: ["one", "two", "three"] },
						],
						writerError: undefined,
						stored: true,
						byteLen: Buffer.byteLength(stored),
						largestPart:
							adapter === "postgres" ? Buffer.byteLength(lines.one + lines.two + lines.three) : PART_BYTES,
						indexed: "SessionIndexUnconfirmedError",
						reconciled: Buffer.byteLength(stored),
					});
				} finally {
					release();
					await storage.drain().catch(() => undefined);
				}
			},
			TIMEOUT,
		);
	});
}
