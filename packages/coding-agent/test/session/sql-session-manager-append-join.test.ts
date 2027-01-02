/**
 * The session manager on a SQL store that takes receipts sends each append call as one request. Entries recorded
 * while one of its append requests is in flight wait in the manager; once it has answered they go as one call, or as
 * the fewest calls of at most `SESSION_TAIL_APPEND_CHUNK_BYTES` each, in the order recorded. A waiting entry is never
 * sent after a refusal: when the request in flight, or the call that joins the waiting entries, is refused before its
 * COMMIT, every entry it kept waiting fails with that refusal, stays in the manager's memory, and the next flush
 * stores it once.
 *
 * Runs on SQLite always, on PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway database, and on MySQL or
 * MariaDB when `OMP_TEST_SQL_MYSQL_URL` does.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SESSION_TAIL_APPEND_CHUNK_BYTES, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionWriteNotSentError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { dropSessionStoreTables } from "../helpers/sql-session-storage";
import { type Answer, answerOf, count, seed, session } from "./sql-chain9-fixture";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, until, userTurn } from "./sql-session-lease-fixture";
import { TestClient, type TransactionRecord } from "./sql-transaction-recorder";

const OPTIONS = { suppressBreadcrumb: true } as const;
const TIMEOUT = 120_000;

/** The marker of the `n`th entry of a case, which its line carries. */
function tag(n: number): string {
	return `[entry-${n.toString().padStart(2, "0")}]`;
}

/** Whether `record` wrote parts of a session: an append or a whole write. */
function writesParts(db: LeaseDb, record: TransactionRecord): boolean {
	const insert = new RegExp(`\\bINSERT INTO \\S*\\b${db.table}_parts\\b`);
	return record.statements.some(statement => insert.test(statement));
}

/**
 * The entries of `tags` whose lines `record` bound, in the order its bound text holds them. The parts of one line are
 * bound in order, so a marker cut by a part boundary joins up again.
 */
function carried(record: TransactionRecord, file: string, tags: readonly string[]): string[] {
	const text = record.values.filter(value => typeof value === "string" && value !== file).join("");
	return tags.filter(each => text.includes(each)).sort((a, b) => text.indexOf(a) - text.indexOf(b));
}

/** Each part-writing transaction from `from` on: whether it committed, and which of `tags` it carried. */
function partWrites(db: LeaseDb, client: TestClient, from: number, file: string, tags: readonly string[]) {
	return client.transactions
		.slice(from)
		.filter(record => writesParts(db, record))
		.map(record => ({ committed: record.committed, entries: carried(record, file, tags) }));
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

/** Each append request `store` queues from now on: its line, and its answer once it settles. */
function spyRequests(store: SqlSessionStorage): Array<{ line: string; answer?: Answer }> {
	const requests: Array<{ line: string; answer?: Answer }> = [];
	const queue = store._queueAppend.bind(store);
	Object.defineProperty(store, "_queueAppend", {
		configurable: true,
		value: (...args: Parameters<typeof store._queueAppend>) => {
			const queued = queue(...args);
			const request: { line: string; answer?: Answer } = { line: args[1] };
			requests.push(request);
			void answerOf(queued.settled).then(answer => {
				request.answer = answer;
			});
			return queued;
		},
	});
	return requests;
}

/**
 * Let the caller of the next append request `store` queues hear its answer `ms` after the store settled it: the store's
 * queue for the path is empty by then, and the entries that wait behind it are still in the manager.
 */
function answerLate(store: SqlSessionStorage, ms: number): void {
	const queue = store._queueAppend.bind(store);
	let armed = true;
	Object.defineProperty(store, "_queueAppend", {
		configurable: true,
		value: (...args: Parameters<typeof store._queueAppend>) => {
			const queued = queue(...args);
			if (!armed) return queued;
			armed = false;
			const settled = queued.settled.then(
				async outcome => {
					await Bun.sleep(ms);
					return outcome;
				},
				async (error: unknown) => {
					await Bun.sleep(ms);
					throw error;
				},
			);
			return { ...queued, settled };
		},
	});
}

/** A manager of a seeded session on a store of `db` whose transactions `client` records, claimed and flushed. */
async function openManager(db: LeaseDb, client: TestClient, n: number) {
	const store = await db.open({ lease: STILL, wrap: inner => client.wrap(inner) });
	const s = session(n);
	const seeded = await seed(db, s.file, s.id);
	const manager = await SessionManager.open(s.file, path.dirname(s.file), store, OPTIONS);
	await manager.claimOpenedSession({});
	await manager.flush();
	return { store, manager, file: s.file, seeded };
}

/** Which of `tags` `text` holds, in its order, and whether each is there once. */
function order(text: string | undefined, tags: readonly string[]): { order: string[]; once: boolean } {
	const found = tags.filter(each => count(text, each) > 0);
	return {
		order: found.sort((a, b) => text!.indexOf(a) - text!.indexOf(b)),
		once: tags.every(each => count(text, each) === 1),
	};
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`The manager joins the entries that wait behind its append (${adapter})`, () => {
		it(
			"sends the entries recorded while its append is in flight as one call, in one transaction, in the order recorded",
			async () => {
				// If this regresses, a busy session sends one request, and one transaction, for each entry that arrived
				// while an earlier append was in flight: many times the time and the round trips on a remote server.
				await using db = await openLeaseDb(adapter, url!);
				const client = new TestClient();
				const { manager, file, seeded } = await openManager(db, client, 71);
				const from = client.transactions.length;
				const waiting = Array.from({ length: 10 }, (_, n) => tag(n + 1));
				const held = holdNextPartWrite(db, client);
				manager.appendMessage(userTurn(`${tag(0)} the entry whose append is in flight`));
				await held.reached;
				for (const each of waiting)
					manager.appendMessage(userTurn(`${each} recorded while the append is in flight`));
				held.release();
				await manager.flush();
				const row = await db.row(file);
				await manager.close();
				expect({
					transactions: partWrites(db, client, from, file, [tag(0), ...waiting]),
					stored: order(row?.content, [tag(0), ...waiting]),
					kept: row?.content.startsWith(seeded),
				}).toEqual({
					// The entry in flight, then every waiting entry in one transaction, in the order recorded.
					transactions: [
						{ committed: true, entries: [tag(0)] },
						{ committed: true, entries: waiting },
					],
					stored: { order: [tag(0), ...waiting], once: true },
					kept: true,
				});
			},
			TIMEOUT,
		);

		it(
			"keeps a drain of the store waiting until the entries that wait behind its append are queued, and stores them",
			async () => {
				// If this regresses, a drain of the store (as a caller that holds no manager runs, and the exit) sees no
				// write once the append in flight has ended, and returns before the manager queues the entries that
				// waited behind it. Here the manager hears the answer of its append a while after the store settled it.
				await using db = await openLeaseDb(adapter, url!);
				const client = new TestClient();
				const { store, manager, file } = await openManager(db, client, 74);
				const waiting = Array.from({ length: 3 }, (_, n) => tag(n + 1));
				answerLate(store, 100);
				const held = holdNextPartWrite(db, client);
				manager.appendMessage(userTurn(`${tag(0)} the entry whose append is in flight`));
				await held.reached;
				for (const each of waiting)
					manager.appendMessage(userTurn(`${each} recorded while the append is in flight`));
				const drained = store.drain();
				held.release();
				await drained;
				const row = await db.row(file);
				await manager.close();
				expect(order(row?.content, [tag(0), ...waiting])).toEqual({ order: [tag(0), ...waiting], once: true });
			},
			TIMEOUT,
		);

		it(
			"stores the entries that wait behind its append once each, in order, with no failure, when a rewrite closes its writer meanwhile",
			async () => {
				// If this regresses, the entries that waited go through the writer the rewrite closed once the append in
				// flight answers, and the session reports "Writer closed". Here the manager hears the answer of its
				// append a while after the store settled it, so the rewrite closes the writer while the entries wait.
				await using db = await openLeaseDb(adapter, url!);
				const client = new TestClient();
				const { store, manager, file } = await openManager(db, client, 75);
				const failures: string[] = [];
				const stop = manager.onPersistenceError(error => failures.push(error.message));
				const waiting = Array.from({ length: 3 }, (_, n) => tag(n + 1));
				answerLate(store, 100);
				const held = holdNextPartWrite(db, client);
				manager.appendMessage(userTurn(`${tag(0)} the entry whose append is in flight`));
				await held.reached;
				for (const each of waiting)
					manager.appendMessage(userTurn(`${each} recorded while the append is in flight`));
				const rewritten = manager.rewriteEntries();
				held.release();
				await rewritten;
				await manager.flush();
				const row = await db.row(file);
				stop();
				await manager.close();
				expect({ failures, stored: order(row?.content, [tag(0), ...waiting]) }).toEqual({
					failures: [],
					stored: { order: [tag(0), ...waiting], once: true },
				});
			},
			TIMEOUT,
		);

		it(
			"sends waiting entries that pass the 4 MiB call bound as the fewest calls within it, in the order recorded",
			async () => {
				// If this regresses, the waiting entries go one call each, or in one call past the bound, which builds a
				// string as long as everything that waited.
				await using db = await openLeaseDb(adapter, url!);
				const client = new TestClient();
				const { manager, file, seeded } = await openManager(db, client, 72);
				const from = client.transactions.length;
				// Twelve entries of about 400 KB: about 4.8 MB, past one call.
				const waiting = Array.from({ length: 12 }, (_, n) => tag(n + 1));
				const held = holdNextPartWrite(db, client);
				manager.appendMessage(userTurn(`${tag(0)} the entry whose append is in flight`));
				await held.reached;
				for (const [n, each] of waiting.entries())
					manager.appendMessage(userTurn(`${each} ${"a".repeat(400_000 + n)}`));
				held.release();
				await manager.flush();
				const row = await db.row(file);
				await manager.close();
				// The calls the bound allows: whole lines in the order recorded, a call closed when the next line would
				// pass SESSION_TAIL_APPEND_CHUNK_BYTES.
				const lines = (row?.content ?? "").slice(seeded.length).split(/(?<=\n)/);
				const bytes = waiting.map(each => Buffer.byteLength(lines.find(line => line.includes(each)) ?? ""));
				const fewest: string[][] = [];
				let size = 0;
				for (const [n, each] of waiting.entries()) {
					if (fewest.length > 0 && size + bytes[n]! <= SESSION_TAIL_APPEND_CHUNK_BYTES) {
						fewest.at(-1)!.push(each);
						size += bytes[n]!;
					} else {
						fewest.push([each]);
						size = bytes[n]!;
					}
				}
				expect({
					pastBound: bytes.reduce((sum, each) => sum + each, 0) > SESSION_TAIL_APPEND_CHUNK_BYTES,
					calls: fewest.length,
					transactions: partWrites(db, client, from, file, [tag(0), ...waiting]),
					stored: order(row?.content, [tag(0), ...waiting]),
				}).toEqual({
					pastBound: true,
					calls: 2,
					transactions: [
						{ committed: true, entries: [tag(0)] },
						...fewest.map(entries => ({ committed: true, entries })),
					],
					stored: { order: [tag(0), ...waiting], once: true },
				});
			},
			TIMEOUT,
		);

		for (const refused of ["the append in flight", "the call that joins the waiting entries"] as const) {
			it(
				`sends nothing after a refusal of ${refused} before its COMMIT: every entry that waited fails with it and stays in memory, and the next flush stores each once, in order`,
				async () => {
					// If this regresses, a waiting entry lands after the gap a refused one leaves, or is lost with it.
					await using db = await openLeaseDb(adapter, url!);
					const client = new TestClient();
					const { store, manager, file, seeded } = await openManager(
						db,
						client,
						refused === "the append in flight" ? 73 : 74,
					);
					const reported: Error[] = [];
					const stop = manager.onPersistenceError(error => reported.push(error));
					const requests = spyRequests(store);
					const from = client.transactions.length;
					const joined = refused !== "the append in flight";
					const waiting = Array.from({ length: 10 }, (_, n) => tag(n + 1));
					// Recorded while the joined call is in flight: it waits behind that call.
					const late = tag(11);
					const all = [tag(0), ...waiting, ...(joined ? [late] : [])];
					const refusal = new Error("canceling statement due to statement timeout");
					// The statement that carries the refused line fails before its COMMIT, as a statement timeout does.
					const refuse = (marker: string, during: () => void): void => {
						client.beforeStatement = (_query, values) => {
							if (!values.some(value => typeof value === "string" && value.includes(marker))) return;
							client.beforeStatement = undefined;
							during();
							throw refusal;
						};
					};
					const record = (tags: readonly string[]): void => {
						for (const each of tags)
							manager.appendMessage(userTurn(`${each} recorded while an append is in flight`));
					};
					if (!joined) {
						refuse(tag(0), () => record(waiting));
						manager.appendMessage(userTurn(`${tag(0)} the entry whose append is refused`));
					} else {
						const held = holdNextPartWrite(db, client);
						manager.appendMessage(userTurn(`${tag(0)} the entry whose append is in flight`));
						await held.reached;
						record(waiting);
						refuse(tag(1), () => record([late]));
						held.release();
					}
					await until(() => reported.length > 0, 30_000, { what: "the refusal" });
					await store.drain(file).catch(() => undefined);
					await until(() => requests.every(request => request.answer !== undefined), 30_000, {
						what: "every request's answer",
					});
					const sent = partWrites(db, client, from, file, all);
					// What each waiting entry's request answered, or that it sent none.
					const outcomes = all.slice(1).map(each => {
						const request = requests.find(candidate => candidate.line.includes(each));
						const error = request?.answer?.error;
						if (!request) return "not sent";
						if (error === refusal) return "refused";
						if (error instanceof SessionWriteNotSentError && error.cause === refusal) return "not sent";
						return `${each}: ${request.answer?.answer}`;
					});
					const memory = manager.getEntries().map(entry => JSON.stringify(entry));
					const inMemory = all.map(each => memory.filter(text => text.includes(each)).length);
					const before = client.transactions.length;
					const flushed = await manager.flush().then(
						() => "ok",
						(error: unknown) => (error instanceof Error ? error.name : String(error)),
					);
					const row = await db.row(file);
					stop();
					await manager.close().catch(() => undefined);
					expect({
						sent,
						outcomes: outcomes.filter(outcome => outcome !== "refused" && outcome !== "not sent"),
						reported: reported[0] === refusal,
						inMemory,
						flushed,
						flushSent: partWrites(db, client, before, file, all),
						stored: order(row?.content, all),
						kept: row?.content.startsWith(seeded),
					}).toEqual({
						// Nothing after the refused transaction carries an entry.
						sent: joined
							? [
									{ committed: true, entries: [tag(0)] },
									{ committed: false, entries: waiting },
								]
							: [{ committed: false, entries: [tag(0)] }],
						outcomes: [],
						reported: true,
						inMemory: all.map(() => 1),
						flushed: "ok",
						// The flush sends every entry the refusal kept out, as one call.
						flushSent: [{ committed: true, entries: joined ? [...waiting, late] : all }],
						stored: { order: all, once: true },
						kept: true,
					});
				},
				TIMEOUT,
			);
		}
	});
}

/**
 * Run session-close-exit-child.ts with scenario `behind` on `adapter`: B's last entry is held in its write for 500 ms
 * while B records two more entries, which wait in B, and the process exits through postmortem with B still open.
 * Returns the exit code, stderr, and what the store holds for B afterwards.
 */
async function exitWithEntriesBehind(
	adapter: string,
	url: string,
): Promise<{ code: number; stderr: string; b: string }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "append-join-exit-"));
	const dsn = adapter === "sqlite" ? undefined : url;
	try {
		const script = path.join(import.meta.dir, "session-close-exit-child.ts");
		const child = Bun.spawn([process.execPath, script, dir, "500", "behind", ...(dsn ? [dsn] : [])], {
			stdout: "pipe",
			stderr: "pipe",
			// A loaded machine can take many seconds to start the child and open its store.
			timeout: 90_000,
		});
		const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		const files = (await Bun.file(path.join(dir, "files.json")).json()) as { table: string; b: string };
		const sql = new SQL(dsn ?? `sqlite://${path.join(dir, "sessions.db")}`);
		try {
			const value = adapter === "postgres" ? "$1" : "?";
			const rows = (await sql.unsafe(`SELECT content FROM ${files.table} WHERE path = ${value}`, [
				files.b,
			])) as Array<{
				content: unknown;
			}>;
			const parts = (await sql.unsafe(
				`SELECT content FROM ${files.table}_parts WHERE path = ${value} ORDER BY start_offset`,
				[files.b],
			)) as Array<{ content: unknown }>;
			const b = [...rows, ...parts].map(row => String(row.content)).join("");
			return { code, stderr, b };
		} finally {
			if (dsn) await dropSessionStoreTables(sql, files.table, `${files.table}_leases`);
			await sql.close();
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`The exit of the process waits for the entries that wait in a manager (${adapter})`, () => {
		it(
			"stores the entries that wait behind an append in flight when the process exits, once each, in order",
			async () => {
				// If this regresses, the store's wait at exit sees no write once the append in flight ends, and the
				// process exits before the manager sends the entries that waited behind it: they are lost.
				const run = await exitWithEntriesBehind(adapter, url!);
				expect({
					code: run.code,
					unstored: run.stderr.includes("did not store"),
					b: order(run.b, ["B: LAST ENTRY", "B: BEHIND 1", "B: BEHIND 2"]),
				}).toEqual({
					code: 0,
					unstored: false,
					b: { order: ["B: LAST ENTRY", "B: BEHIND 1", "B: BEHIND 2"], once: true },
				});
			},
			TIMEOUT,
		);
	});
}
