/**
 * A PostgreSQL store transaction the server ended for idleness (SQLSTATE 25P03) runs once more on a new connection
 * (INFRA-9126). The server ends a transaction only while it sits idle before its `COMMIT`, so nothing of it
 * committed, and the store runs it again from its opening; a second such end is thrown.
 *
 * The store's connections start with `idle_in_transaction_session_timeout = 300` ms (the server default its write
 * cap honours), and the event loop blocks for longer than that once the answer to a write transaction's opening
 * arrives, so the server ends that transaction before the store's next statement. PostgreSQL only, when
 * `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { isSessionStoreOutage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { openLeaseDb, rejection, reserveWrapped, transcript, userTurn } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
/** A transaction-mode pooler may not pass the `options` startup parameter the real idle cases set (see the lease fixture). */
const POOLED = Boolean(process.env.OMP_TEST_SQL_POSTGRES_POOLER);
const SERVER_IDLE_MS = 300;
const STALL_MS = 800;
const WRITE_OPENING = /^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE\b/;
const ID = "01a2a555-9126-7000-8000-0000000000c1";

function block(ms: number): void {
	const end = performance.now() + ms;
	while (performance.now() < end) {}
}

interface Stalls {
	/** Write openings still to stall after. */
	left: number;
	/** Reserved connections the store took while armed. */
	connections: number;
	/** Answers that were SQLSTATE 25P03. */
	idleEnds: number;
	armed: boolean;
}

function stallingClient(client: SqlSessionStorageClient, stalls: Stalls): SqlSessionStorageClient {
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		if (stalls.armed) stalls.connections++;
		return {
			async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
				let answer: SqlSessionStorageResult;
				try {
					answer = await connection.unsafe(query, values);
				} catch (err) {
					if ((err as { errno?: unknown }).errno === "25P03") stalls.idleEnds++;
					throw err;
				}
				if (stalls.armed && stalls.left > 0 && WRITE_OPENING.test(query)) {
					stalls.left--;
					block(STALL_MS);
				}
				return answer;
			},
		};
	};
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

describe.skipIf(!URL_ENV || POOLED)("a PostgreSQL store transaction the server ended for idleness", () => {
	async function stalled(count: number) {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const stalls: Stalls = { left: 0, connections: 0, idleEnds: 0, armed: false };
		const dsn = new URL(URL_ENV ?? "");
		dsn.searchParams.set("options", `-c idle_in_transaction_session_timeout=${SERVER_IDLE_MS}`);
		const storage = await db.open({
			dsn: dsn.toString(),
			wrap: client => stallingClient(client, stalls),
			lease: { expiryMs: 120_000, heartbeatMs: 40_000 },
		});
		const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
		stalls.left = count;
		stalls.armed = true;
		let error: unknown;
		try {
			await storage.writeText(file, transcript(ID, "after an idle end"));
			await storage.drain();
		} catch (err) {
			error = err;
		} finally {
			stalls.armed = false;
		}
		return { stalls, error, row: await db.row(file) };
	}

	it("runs once more on a new connection, and lands", async () => {
		const { stalls, error, row } = await stalled(1);
		expect({ error, idleEnds: stalls.idleEnds, stallsLeft: stalls.left }).toEqual({
			error: undefined,
			idleEnds: 1,
			stallsLeft: 0,
		});
		// The write's transaction twice, the run again on a connection of its own.
		expect(stalls.connections).toBe(2);
		expect(row?.content).toBe(transcript(ID, "after an idle end"));
	}, 60_000);

	it("runs once more only: a second idle end is thrown", async () => {
		const { stalls, error, row } = await stalled(2);
		// Two attempts, each on its own connection, each ended for idleness (a dead connection's later answers repeat it).
		expect({ connections: stalls.connections, idleEnded: stalls.idleEnds >= 2 }).toEqual({
			connections: 2,
			idleEnded: true,
		});
		expect(error).toMatchObject({ errno: "25P03" });
		expect(row).toBeUndefined();
	}, 60_000);
});

/** Write idle cap 3000 - 2 * 1200 = 600 ms (`postgresWriteIdleCapMs`), and a block longer than that. */
const CAPPED_LEASE = { expiryMs: 3000, heartbeatMs: 1200 };
const PAST_CAP_MS = 1000;

/** Holds one session's transactions right before a statement `before` matches, as many times as it is armed for. */
class SessionGate {
	/** Holds still to come. */
	armed = 0;
	/** Answers that were SQLSTATE 25P03. */
	idleEnds = 0;
	#reached = Promise.withResolvers<void>();
	#go = Promise.withResolvers<void>();

	constructor(
		readonly sessionId: string,
		readonly before: RegExp,
	) {}

	reached(): Promise<void> {
		return this.#reached.promise;
	}

	go(): void {
		const go = this.#go;
		this.#reached = Promise.withResolvers<void>();
		this.#go = Promise.withResolvers<void>();
		go.resolve();
	}

	readonly wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(callback),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => {
			let ours = false;
			return {
				unsafe: async (query, values) => {
					ours ||= query.includes(this.sessionId) || (values?.includes(this.sessionId) ?? false);
					if (ours && this.armed > 0 && this.before.test(query)) {
						this.armed--;
						this.#reached.resolve();
						await this.#go.promise;
					}
					try {
						return await connection.unsafe(query, values);
					} catch (err) {
						if ((err as { errno?: unknown }).errno === "25P03") this.idleEnds++;
						throw err;
					}
				},
			};
		}),
	});
}

describe.skipIf(!URL_ENV)("a session's write open across another session's synchronous step", () => {
	const OTHER = "01a2a555-9126-7000-8000-0000000000d2";
	const APPENDED = "appended across the step";
	const EDITED = "edited across the step";
	const append = (session: SessionManager): Promise<unknown> => {
		session.appendMessage(userTurn(APPENDED));
		return session.flush();
	};
	const rewrite = (session: SessionManager): Promise<unknown> => {
		for (const entry of session.getEntries()) {
			if (entry.type === "message" && entry.message.role === "user") entry.message.content = EDITED;
		}
		return session.rewriteEntries();
	};

	/**
	 * One session settles its own writes and blocks the event loop past the idle cap, `ends` times, while `write` of
	 * another session on the same store stands open before the statement `before`. Answers what the store holds once
	 * that session has flushed, and once it has closed.
	 */
	async function acrossTheStep(write: (session: SessionManager) => Promise<unknown>, before: RegExp, ends: number) {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const gate = new SessionGate(OTHER, before);
		const storage = await db.open({ lease: CAPPED_LEASE, wrap: gate.wrap });
		const sessions = path.join(db.dir.path(), "sessions");
		const open = async (id: string): Promise<SessionManager> => {
			const file = path.join(sessions, `2026-12-25T00-00-00-000Z_${id}.jsonl`);
			await storage.writeText(file, transcript(id, "before the step"));
			return SessionManager.open(file, sessions, storage, { suppressBreadcrumb: true });
		};
		const stored = async (session: SessionManager) => {
			const content = (await db.row(session.getSessionFile() ?? ""))?.content ?? "";
			const ids = content
				.trim()
				.split("\n")
				.flatMap(line => {
					const entry = JSON.parse(line) as { id?: string; type: string };
					return entry.type === "session" || entry.type === "title" ? [] : [entry.id];
				});
			return { ids, written: content.split(APPENDED).length + content.split(EDITED).length - 2 };
		};
		const stepping = await open(ID);
		const writing = await open(OTHER);
		try {
			writing.appendMessage(createAssistantMessage("answered before the step"));
			await writing.flush();
			gate.armed = ends;
			const outcome = write(writing).then(
				() => undefined,
				(err: unknown) => err,
			);
			for (let end = 0; end < ends; end++) {
				await gate.reached();
				await stepping.settleOwnWrites();
				block(PAST_CAP_MS);
				gate.go();
			}
			await outcome;
			await writing.flush();
			const flushed = await stored(writing);
			const entries = writing.getEntries().map(entry => entry.id);
			const sameFile = writing.getSessionFile()?.includes(OTHER);
			await writing.close();
			return { idleEnds: gate.idleEnds, sameFile, entries, flushed, closed: await stored(writing) };
		} finally {
			await writing.close();
			await stepping.close();
		}
	}

	it.each([
		["an append the server ends before its statement", append, /_parts\b/, 1],
		["an append the server ends before its COMMIT", append, /^COMMIT$/, 1],
		["an append the server ends twice", append, /^COMMIT$/, 2],
		["a whole rewrite the server ends before its first change", rewrite, /^(UPDATE|INSERT|DELETE|WITH)\b/, 1],
		["a whole rewrite the server ends before its COMMIT", rewrite, /^COMMIT$/, 1],
		["a whole rewrite the server ends twice", rewrite, /^COMMIT$/, 2],
	] as const)(
		"stores once what %s carries",
		async (_name, write, before, ends) => {
			const { idleEnds, sameFile, entries, flushed, closed } = await acrossTheStep(write, before, ends);

			expect(idleEnds).toBeGreaterThanOrEqual(ends);
			expect(sameFile).toBe(true);
			expect(flushed).toEqual({ ids: entries, written: 1 });
			// The close adds only its own entries, after these.
			expect({ ids: closed.ids.slice(0, entries.length), written: closed.written }).toEqual(flushed);
		},
		60_000,
	);
});

/** A PostgreSQL error as Bun.SQL reports the server's end of an idle transaction. */
function idleEnd(): Error {
	return Object.assign(new Error("terminating connection due to idle-in-transaction timeout"), {
		name: "PostgresError",
		code: "ERR_POSTGRES_SERVER_ERROR",
		errno: "25P03",
		severity: "FATAL",
	});
}

describe.skipIf(!URL_ENV)("an append that ran again after an idle end, whose fence then waits past its bound", () => {
	it("is refused as the fence's lock timeout (an outage), as on its first attempt", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const plan = { armed: false, ended: false, locked: undefined as undefined | (() => Promise<void>) };
		const storage = await db.open({
			lease: { expiryMs: 120_000, heartbeatMs: 40_000 },
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({
					async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
						if (plan.armed && !plan.ended && /^COMMIT$/.test(query.trim())) {
							// The first attempt ran its fence and statements; the server ends it before its COMMIT.
							plan.ended = true;
							throw idleEnd();
						}
						if (plan.armed && plan.ended && !plan.locked && WRITE_OPENING.test(query)) {
							// The run-again's fence meets a lease row another transaction holds past the bound.
							plan.locked = await db.lockLeaseRow(ID);
						}
						return connection.unsafe(query, values);
					},
				})),
			}),
		});
		const file = path.join(db.dir.path(), "sessions", `2026-12-25T00-00-00-000Z_${ID}.jsonl`);
		const release = await storage.acquireSessionClaim?.(ID, file);
		expect(release).toBeFunction();
		await storage.writeText(file, transcript(ID, "fenced"));
		const writer = storage.openWriter(file);
		await writer.append(`${JSON.stringify({ type: "custom", id: "w0" })}\n`);
		plan.armed = true;
		let error: unknown;
		try {
			error = await rejection(writer.append(`${JSON.stringify({ type: "custom", id: "w1" })}\n`));
		} finally {
			plan.armed = false;
			await plan.locked?.();
		}
		expect({ ended: plan.ended, locked: plan.locked !== undefined }).toEqual({ ended: true, locked: true });
		expect(isSessionStoreOutage(error)).toBe(true);
		expect(error).toMatchObject({ errno: "55P03" });
		expect(storage.sessionClaimLost?.(ID)).toBe(false);
		await writer.close().catch(() => undefined);
		release?.();
	}, 60_000);
});

describe.skipIf(!URL_ENV)("start-up whose table check the server ended for idleness", () => {
	it("judges the tables by the attempt that ran again, not by the ended one", async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		const first = await db.open({ lease: { expiryMs: 120_000, heartbeatMs: 40_000 } });
		await first.drain();
		// A column the store does not declare: start-up refuses the table while it is there.
		await db.sql(`ALTER TABLE ${db.table} ADD COLUMN extra_col text`);
		const plan = { inCheck: false, ended: false };
		await db.open({
			lease: { expiryMs: 120_000, heartbeatMs: 40_000 },
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, connection => ({
					async unsafe(query: string, values?: unknown[]): Promise<SqlSessionStorageResult> {
						// The table check's first statement: whether the session table's path is indexed.
						if (query.includes("a.attname = 'path' AND m.amname = 'btree'")) plan.inCheck = true;
						if (plan.inCheck && !plan.ended && /^COMMIT$/.test(query.trim())) {
							// The first attempt read the extra column; the operator drops it; the server ends the attempt.
							plan.ended = true;
							await db.sql(`ALTER TABLE ${db.table} DROP COLUMN extra_col`);
							throw idleEnd();
						}
						return connection.unsafe(query, values);
					},
				})),
			}),
		});
		expect(plan).toEqual({ inCheck: true, ended: true });
	}, 60_000);
});
