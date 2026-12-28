/**
 * What SQL storage and `SessionManager` read back after a whole write of a session failed. A lock wait past its bound
 * that ends the write before its COMMIT stores nothing, so nothing is read back: a session whose rewrite a lock keeps
 * out sends it again for a whole window, and each refusal would read the stored transcript twice. After any other
 * failure, a COMMIT whose answer failed above all, the body may be stored, and only a read tells: the store reads the
 * body back once, at once, and the session then settles its file from the row, the header and the bytes past the size
 * the store last confirmed, which stay the same however long the session is. SQLite always;
 * PostgreSQL and MySQL when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database, and a server that
 * rolls back only the statement that waited beside one that rolls back the transaction
 * (`OMP_TEST_SQL_MYSQL_ROT_URL`, `innodb_rollback_on_timeout=ON`).
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isSessionStoreLockWait } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { byteSize } from "../helpers/longest-value";
import { generateSession, KiB, MiB } from "./resume-tail-fixture";
import {
	LEASE_BACKENDS,
	type LeaseDb,
	MYSQL_ROT_URL,
	openLeaseDb,
	rejection,
	reserveWrapped,
	STILL,
	transcript,
	userTurn,
} from "./sql-session-lease-fixture";

const ID = "01a1f200-0000-7000-8000-000000000001";
/** The text of the stored turn, which every read of the stored transcript returns. */
const STORED = "the turn the store holds";
/** The lock-wait window of the manager cases, longer than one 2 s fence wait. */
const WINDOW_MS = 5000;
/** The body a whole write replaces {@link STORED} with. */
const REPLACED = transcript(ID, "a longer turn that a whole write puts in place of the stored one");

const SERVERS = [
	...LEASE_BACKENDS.map(({ adapter, url }) => ({ server: adapter as string, adapter, url })),
	{ server: "mysql, innodb_rollback_on_timeout=ON", adapter: "mysql" as const, url: MYSQL_ROT_URL },
];

function sessionFile(db: LeaseDb): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${ID}.jsonl`);
}

function holdsStoredText(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(holdsStoredText);
	if (value instanceof Uint8Array) return Buffer.from(value).includes(STORED);
	if (typeof value === "object" && value !== null) return Object.values(value).some(holdsStoredText);
	return typeof value === "string" && value.includes(STORED);
}

/** A session of 5 MiB, or of `turns` turns: {@link STORED} as `m1`, then a turn of 128 KiB after another. */
function longTranscript(turns = 41): string {
	const turn = { role: "user", content: "x".repeat(128 * 1024), timestamp: 1 };
	const lines = [transcript(ID, STORED)];
	for (let n = 2; n <= turns; n++) {
		const entry = { type: "message", id: `m${n}`, parentId: `m${n - 1}`, timestamp: "2026-11-17T00:00:00.000Z" };
		lines.push(`${JSON.stringify({ ...entry, message: turn })}\n`);
	}
	return lines.join("");
}

/** The bytes of every string and buffer in a statement's answer. */
function answeredBytes(value: unknown): number {
	if (Array.isArray(value)) return value.reduce((bytes: number, item) => bytes + answeredBytes(item), 0);
	if (typeof value !== "object" || value === null || value instanceof Uint8Array) return byteSize(value);
	return Object.values(value).reduce((bytes: number, item) => bytes + answeredBytes(item), 0);
}

/** The statements one store sends, watched on the connection that sends them. */
class Wire {
	/** How many statements answered with text of the stored transcript. */
	reads = 0;
	/** The bytes the server answered every statement on the tables that hold transcripts with. */
	transcriptBytes = 0;
	/** Runs ahead of each statement on its connection; `rowWritten` once its transaction has written a session's row. */
	before?: (query: string, connection: SqlSessionStorageTransaction, rowWritten: boolean) => Promise<void>;
	/** Runs once a transaction that wrote a session's row has committed: what it throws stands for COMMIT's answer. */
	committed?: () => void;
	readonly #writesRow: RegExp;
	readonly #onTranscripts: RegExp;

	constructor(table: string) {
		this.#writesRow = new RegExp(`\\b(?:INSERT (?:IGNORE )?INTO|UPDATE) \\S*${table}\\b`);
		this.#onTranscripts = new RegExp(`\\b${table}(?:_parts)?\\b`);
	}

	readonly wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: this.#watch(client, { rowWritten: false }).unsafe,
		transaction: async callback => {
			const state = { rowWritten: false };
			await client.transaction(transaction => callback(this.#watch(transaction, state)));
			if (state.rowWritten) this.committed?.();
		},
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => this.#watch(connection, { rowWritten: false })),
	});

	#watch(executor: SqlSessionStorageTransaction, state: { rowWritten: boolean }): SqlSessionStorageTransaction {
		return {
			unsafe: async (query, values): Promise<SqlSessionStorageResult> => {
				await this.before?.(query, executor, state.rowWritten);
				const answer = await executor.unsafe(query, values);
				if (holdsStoredText(answer)) this.reads++;
				if (this.#onTranscripts.test(query)) this.transcriptBytes += answeredBytes(answer);
				if (this.#writesRow.test(query)) state.rowWritten = true;
				if (query === "COMMIT" && state.rowWritten) {
					state.rowWritten = false;
					this.committed?.();
				}
				return answer;
			},
		};
	}
}

/** A store on `db` that `wire` watches, claiming the stored session at `file`, which holds `content`. */
async function openStored(
	db: LeaseDb,
	content = transcript(ID, STORED),
): Promise<{ storage: SqlSessionStorage; wire: Wire; file: string }> {
	const wire = new Wire(db.table);
	const storage = await db.open({ lease: STILL, wrap: wire.wrap });
	Object.defineProperty(storage, "lockWaitWindowMs", { value: WINDOW_MS });
	const file = sessionFile(db);
	await storage.writeText(file, content);
	wire.reads = 0;
	return { storage, wire, file };
}

/** The stored session at `file`, resumed with its claim held. */
async function resumed(storage: SqlSessionStorage, file: string): Promise<SessionManager> {
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	await manager.claimOpenedSession();
	await manager.flush();
	return manager;
}

/** Edit the turn {@link STORED} in place, and what the rewrite that carries the edit rejects with. */
function refusedEdit(manager: SessionManager): Promise<unknown> {
	manager.updateEntryBody("m1", entry => {
		if (entry.type === "message" && entry.message.role === "user") entry.message.content = "edited in place";
	});
	return rejection(manager.rewriteEntries());
}

/** The two whole writes `SessionManager` makes: in one transaction, or streamed under a staging path and swapped in. */
const WRITES = [
	{
		via: "one transaction",
		write: (storage: SqlSessionStorage, file: string) => storage.writeTextAtomic(file, REPLACED),
	},
	{
		via: "a staged stream",
		write: (storage: SqlSessionStorage, file: string) =>
			storage.writeLinesAtomic(
				file,
				REPLACED.split(/(?<=\n)/).filter(line => line.length > 0),
			),
	},
];

/** Lock the stored parts of `file` on a connection of their own until disposal, the session's row left free. */
async function lockParts(db: LeaseDb, file: string): Promise<AsyncDisposable> {
	const client = new SQL(db.dsn, { max: 1 });
	const connection = await client.reserve();
	// The default level of MySQL and MariaDB also locks the gap after the rows, where a stream stages its parts.
	if (db.adapter === "mysql") await connection.unsafe("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
	await connection.unsafe("BEGIN");
	const locked = (await connection.unsafe(
		`SELECT start_offset FROM ${db.table}_parts WHERE path = ${db.adapter === "postgres" ? "$1" : "?"} FOR UPDATE`,
		[file],
	)) as unknown[];
	expect(locked.length).toBeGreaterThan(0);
	return {
		async [Symbol.asyncDispose]() {
			await connection.unsafe("ROLLBACK");
			connection.release();
			await client.end();
		},
	};
}

/** Whether the server still holds a transaction open on its connection `id`. */
async function transactionOpen(db: LeaseDb, id: unknown): Promise<boolean> {
	if (db.adapter === "postgres") {
		const rows = await db.sql("SELECT xact_start FROM pg_stat_activity WHERE pid = @1", [id]);
		return rows.some(row => row.xact_start !== null);
	}
	const rows = await db.sql("SELECT trx_id FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = @1", [id]);
	return rows.length > 0;
}

function lostConnection(): Error {
	return Object.assign(new Error("Connection closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
}

for (const { server, adapter, url } of SERVERS) {
	describe.skipIf(!url)(`a whole write that failed (${server})`, () => {
		for (const { via, write } of WRITES) {
			// The server that undoes only the statement that waited keeps the row's change until the transaction ends.
			it.skipIf(adapter === "sqlite")(
				`stores nothing, leaves no transaction open and is not read back when a lock wait ends it after it changed the session's row, in ${via}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const { storage, wire, file } = await openStored(db);
					const before = await db.row(file);
					await using _parts = await lockParts(db, file);
					let refusedAt: { id: unknown; rowWritten: boolean } | undefined;
					wire.before = async (query, connection, rowWritten) => {
						if (!/^DELETE FROM \S+_parts\S* WHERE path = \S+$/.test(query) || refusedAt) return;
						const postgres = adapter === "postgres";
						await connection.unsafe(
							postgres ? "SET LOCAL lock_timeout = 300" : "SET SESSION innodb_lock_wait_timeout = 1",
						);
						const [backend] = (await connection.unsafe(
							`SELECT ${postgres ? "pg_backend_pid()" : "CONNECTION_ID()"} AS id`,
						)) as Array<{ id: unknown }>;
						refusedAt = { id: backend?.id, rowWritten };
					};
					const error = await rejection(write(storage, file));
					expect({
						lockWait: isSessionStoreLockWait(error),
						rowWritten: refusedAt?.rowWritten,
						open: await transactionOpen(db, refusedAt?.id),
						stored: await db.row(file),
						size: storage.statSync(file).size,
						reads: wire.reads,
					}).toEqual({
						lockWait: true,
						rowWritten: true,
						open: false,
						stored: before,
						size: before?.byteLen ?? -1,
						reads: 0,
					});
				},
				30_000,
			);

			// A server can answer COMMIT itself with a lock wait, so the code alone does not tell what is stored.
			for (const { answer, error } of [
				{ answer: "a lost connection", error: lostConnection },
				{
					answer: "a lock wait",
					error: () => Object.assign(new Error("lock wait"), { errno: adapter === "mysql" ? 1205 : "55P03" }),
				},
			]) {
				it(`counts as stored when ${answer} answers its COMMIT and the read finds its body, in ${via}`, async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const { storage, wire, file } = await openStored(db);
					let answered = 0;
					wire.committed = () => {
						if (answered++ === 0) throw error();
					};
					await write(storage, file);
					expect({ answered, stored: (await db.row(file))?.content, size: storage.statSync(file).size }).toEqual({
						answered: 1,
						stored: REPLACED,
						size: Buffer.byteLength(REPLACED),
					});
				});
			}

			it(`is read back when it loses its connection before its COMMIT, in ${via}`, async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { storage, wire, file } = await openStored(db);
				wire.before = async (_query, _connection, rowWritten) => {
					if (!rowWritten) return;
					wire.before = undefined;
					throw lostConnection();
				};
				const error = await rejection(write(storage, file));
				expect({
					error: String(error),
					read: wire.reads > 0,
					stored: (await db.row(file))?.content,
				}).toEqual({ error: "Error: Connection closed", read: true, stored: transcript(ID, STORED) });
			});
		}

		it.skipIf(adapter === "sqlite")(
			"reads nothing of the transcript for a refused rewrite nor for a window of them, and leaves the session as a read that finds the old body does",
			async () => {
				const read = await refusedSession(adapter, url ?? "", true);
				const skipped = await refusedSession(adapter, url ?? "", false);
				expect(skipped.states).toEqual(read.states);
				expect({
					skipped: skipped.reads,
					readForOne: (read.reads[0] ?? 0) > 0,
					readForAWindow: (read.reads[1] ?? 0) > 0,
					resent: skipped.wholeWrites > 2,
				}).toEqual({ skipped: [0, 0], readForOne: true, readForAWindow: true, resent: true });
			},
			60_000,
		);

		it.skipIf(adapter === "sqlite")(
			"answers no byte of a session of 5 MiB while a lock lasts, however many times the session is sent",
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { storage, wire, file } = await openStored(db, longTranscript());
				const manager = await resumed(storage, file);
				const opening = wire.transcriptBytes;
				// What was answered since the lock began, at the start of each send and once the wait is over.
				const answered: number[] = [];
				const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
				storage.writeLinesAtomic = (...args) => {
					answered.push(wire.transcriptBytes);
					return writeLinesAtomic(...args);
				};
				const unlock = await db.lockLeaseRow(ID);
				try {
					wire.transcriptBytes = 0;
					await refusedEdit(manager);
					manager.appendMessage(userTurn("behind the edit"));
					await rejection(manager.flush());
					answered.push(wire.transcriptBytes);
				} finally {
					await unlock();
				}
				expect({
					readWholeAtOpening: opening > 5 * 1024 * 1024,
					sentAgain: answered.length > 3,
					answered,
				}).toEqual({ readWholeAtOpening: true, sentAgain: true, answered: answered.map(() => 0) });
				await manager.flush();
				await manager.close();
			},
			60_000,
		);
	});
}

/** The most the server may answer for one read-back of an append: the header's window and what the append left. */
const HEADER_AND_TAIL = 64 * 1024 + 4 * 1024;

/** A session whose next append's COMMIT lands without its answer: `lose()` makes that append, and counts from there. */
function unanswered(wire: Wire, manager: SessionManager) {
	let away = false;
	wire.before = async () => {
		if (away) throw lostConnection();
	};
	return {
		async lose(goesAway = false): Promise<void> {
			const failed = Promise.withResolvers<void>();
			const stop = manager.onPersistenceError(() => failed.resolve());
			wire.committed = () => {
				wire.committed = undefined;
				away = goesAway;
				throw lostConnection();
			};
			manager.appendMessage(userTurn("the append whose answer was lost"));
			await failed.promise;
			stop();
			wire.transcriptBytes = 0;
		},
		back(): void {
			away = false;
		},
	};
}

for (const { adapter, url } of LEASE_BACKENDS) {
	describe.skipIf(!url)(`the read-back of a write that lost its answer (${adapter})`, () => {
		it("answers the header and the tail for an append, as many bytes for a session of 1 MiB as for one of 5 MiB", async () => {
			const answered: number[] = [];
			for (const turns of [9, 41]) {
				await using db = await openLeaseDb(adapter, url ?? "");
				const { storage, wire, file } = await openStored(db, longTranscript(turns));
				const manager = await resumed(storage, file);
				await unanswered(wire, manager).lose();
				manager.appendMessage(userTurn("after it"));
				await manager.flush();
				answered.push(wire.transcriptBytes);
				expect((await db.row(file))?.content.split('"after it"').length).toBe(2);
				await manager.close();
			}
			const [short = 0, long = 0] = answered;
			expect({ bounded: long <= HEADER_AND_TAIL, grows: long - short > 1024, read: short > 0 }).toEqual({
				bounded: true,
				grows: false,
				read: true,
			});
		}, 60_000);

		it("answers no more than that at each try while the store fails after the header", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { storage, wire, file } = await openStored(db, longTranscript());
			const manager = await resumed(storage, file);
			await unanswered(wire, manager).lose();
			const readChunks = storage.readChunks.bind(storage);
			let failures = 3;
			vi.spyOn(storage, "readChunks").mockImplementation(((...args: Parameters<typeof readChunks>) => {
				if (failures-- > 0) throw lostConnection();
				return readChunks(...args);
			}) as typeof storage.readChunks);
			let tries = 0;
			const refresh = storage.refresh.bind(storage);
			storage.refresh = scope => {
				tries++;
				return refresh(scope);
			};
			const outcomes: string[] = [];
			manager.appendMessage(userTurn("after it"));
			while (outcomes.at(-1) !== "stored" && outcomes.length < 5) {
				outcomes.push(
					await manager.flush().then(
						() => "stored",
						(error: unknown) => String(error),
					),
				);
			}
			expect({
				first: outcomes[0],
				last: outcomes.at(-1),
				tries,
				bounded: wire.transcriptBytes <= tries * HEADER_AND_TAIL,
				stored: (await db.row(file))?.content.split('"after it"').length,
			}).toEqual({ first: "Error: Connection closed", last: "stored", tries: 4, bounded: true, stored: 2 });
			await manager.close();
		}, 60_000);

		it("answers nothing of the session while the store is away, and reads no older entry of one resumed in part", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const generated = await generateSession(db.dir.join("generated"), 3 * MiB, { lastBefore: 300 * KiB });
			const wire = new Wire(db.table);
			const storage = await db.open({ lease: STILL, wrap: wire.wrap });
			const file = path.join(db.dir.path(), "sessions", "-project-", path.basename(generated.file));
			await storage.writeText(file, await Bun.file(generated.file).text());
			const manager = await resumed(storage, file);
			const inPart = !manager.isHistoryLoaded();
			const lost = unanswered(wire, manager);
			await lost.lose(true);
			manager.appendMessage(userTurn("after it"));
			await rejection(manager.flush());
			const whileAway = wire.transcriptBytes;
			lost.back();
			await manager.flush();
			expect({
				inPart,
				whileAway,
				bounded: wire.transcriptBytes > 0 && wire.transcriptBytes <= HEADER_AND_TAIL,
				stillInPart: !manager.isHistoryLoaded(),
				stored: (await db.row(file))?.content.split('"after it"').length,
			}).toEqual({ inPart: true, whileAway: 0, bounded: true, stillInPart: true, stored: 2 });
			await manager.close();
		}, 60_000);

		it("reads the body of a whole rewrite at most once, by the store at once, and settles it later from the row", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { storage, wire, file } = await openStored(db, longTranscript());
			const manager = await resumed(storage, file);
			const size = storage.statSync(file).size;
			let away = false;
			wire.before = async () => {
				if (away) throw lostConnection();
			};
			let writes = 0;
			const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
			storage.writeLinesAtomic = (...args) => {
				writes++;
				return writeLinesAtomic(...args);
			};
			const rewrite = async (goesAway: boolean): Promise<{ bytes: number; stored: boolean; writes: number }> => {
				wire.committed = () => {
					wire.committed = undefined;
					away = goesAway;
					throw lostConnection();
				};
				wire.transcriptBytes = 0;
				writes = 0;
				const outcome = await refusedEdit(manager).then(
					() => "refused",
					() => "stored",
				);
				if (goesAway) {
					for (let n = 0; n < 2; n++) await rejection(manager.flush()).catch(() => undefined);
					away = false;
				}
				manager.appendMessage(userTurn("after it"));
				await manager.flush();
				return { bytes: wire.transcriptBytes, stored: outcome === "stored", writes };
			};
			const up = await rewrite(false);
			const down = await rewrite(true);
			expect({
				up: { ...up, bytes: up.bytes <= size + 64 * 1024 },
				down: { ...down, bytes: down.bytes <= HEADER_AND_TAIL },
			}).toEqual({ up: { bytes: true, stored: true, writes: 1 }, down: { bytes: true, stored: false, writes: 1 } });
			await manager.close();
		}, 60_000);

		it("starts at a random time of its own when no caller waits for it, and at once for a flush", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const { storage, wire, file } = await openStored(db);
			const manager = await resumed(storage, file);
			const lost = unanswered(wire, manager);
			const random = vi.spyOn(Math, "random").mockReturnValue(0.4);
			const refresh = storage.refresh.bind(storage);
			let read: PromiseWithResolvers<number> = Promise.withResolvers();
			storage.refresh = scope => {
				read.resolve(performance.now());
				return refresh(scope);
			};
			try {
				await lost.lose();
				let from = performance.now();
				manager.appendMessage(userTurn("no caller waits"));
				const byItself = (await read.promise) - from;
				await manager.flush();
				await lost.lose();
				read = Promise.withResolvers();
				from = performance.now();
				manager.appendMessage(userTurn("a flush waits"));
				const flushed = manager.flush();
				const forAFlush = (await read.promise) - from;
				await flushed;
				expect({ byItself: byItself >= 1100, forAFlush: forAFlush < 800 }).toEqual({
					byItself: true,
					forAFlush: true,
				});
			} finally {
				random.mockRestore();
			}
			await manager.close();
		}, 60_000);
	});
}

/**
 * A stored session whose in-place edit a lock of its lease row keeps out: for one rewrite, then, with an entry
 * appended behind it, for a whole window, then stored once the lock goes. `states` is what the session and its store
 * hold after each, `reads` the statements that read the stored transcript in the first two, and `wholeWrites` the
 * whole writes sent. With `readsBack`, a store that says nothing of its refusals, so each is read back.
 */
async function refusedSession(adapter: LeaseDb["adapter"], url: string, readsBack: boolean) {
	await using db = await openLeaseDb(adapter, url);
	const { storage, wire, file } = await openStored(db);
	if (readsBack) storage.storedNothing = () => false;
	let wholeWrites = 0;
	const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
	storage.writeLinesAtomic = (...args) => {
		wholeWrites++;
		return writeLinesAtomic(...args);
	};
	const manager = await resumed(storage, file);
	const opened = manager.getExpectedFile();
	const state = async (outcome: unknown) => {
		const { durable, onDisk, owedNothing, heldRevision } = manager.captureState();
		const expected = manager.getExpectedFile();
		const content = (await db.row(file))?.content ?? "";
		return {
			outcome: isSessionStoreLockWait(outcome) ? "a lock wait" : outcome,
			frontier: { durable, onDisk },
			expected: { origin: expected?.origin, size: expected?.size, titleSlot: expected?.titleSlot },
			expectsTheFileItOpened: expected === opened,
			owed: {
				owedNothing,
				heldRevision,
				unsaved: manager.holdsUnsavedChange(),
				byClose: manager.closeOwesRewrite(),
			},
			reported: isSessionStoreLockWait(manager.getPersistenceFailure()),
			claim: { lost: storage.sessionClaimLost?.(ID), confirmed: storage.sessionClaimConfirmed?.(ID, file) },
			leases: (await db.leases(ID)).length,
			sameFile: manager.getSessionFile() === file,
			indexed: storage.statSync(file).size,
			stored: ["edited in place", STORED, "behind the edit"].map(text => content.includes(text)),
		};
	};
	const reads: number[] = [];
	const states: Array<Awaited<ReturnType<typeof state>>> = [];
	const unlock = await db.lockLeaseRow(ID);
	try {
		wire.reads = 0;
		states.push(await state(await refusedEdit(manager)));
		reads.push(wire.reads);
		wire.reads = 0;
		manager.appendMessage(userTurn("behind the edit"));
		states.push(await state(await rejection(manager.flush())));
		reads.push(wire.reads);
	} finally {
		await unlock();
	}
	states.push(await state(await manager.flush()));
	await manager.close();
	return { states, reads, wholeWrites };
}
