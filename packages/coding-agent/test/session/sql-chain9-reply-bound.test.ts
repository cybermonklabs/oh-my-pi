/**
 * CHAIN9 (design r6) in the runner of the lease reply bound: a journal write's receipt gate and its `COMMIT` hand-off
 * run inside the bound that covers its session lease check. Two rows, each on PostgreSQL and MySQL, for an append and
 * for a batch. The store's client wraps the server's: once armed, the statement a row names runs on the server, and
 * its answer is kept from the store until the row lets it go.
 *
 * - A write whose own `COMMIT` answers past the bound. The bound gives up on nothing after the lease check answered,
 *   so the write is kept once, with one `COMMIT` and one `done` receipt, and the caller hears no lease timeout. Were
 *   the bound ever to give up after the hand-off, the outcome is the request's, which its settle decides (r6
 *   section 4): an ambiguous outcome, never a lease timeout.
 * - A write whose lease check stalls on its first connection alone. The bound gives up before the hand-off, so that
 *   attempt is `not sent`, and the one resend on a new connection is a second attempt of the same request: on each
 *   connection the same request id, with its receipt gate before the lease check; one `done` receipt; the write kept
 *   once.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import {
	LEASE_REPLY_BOUND_MS,
	type SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { count, RELEASED_DELETE, receipts } from "./sql-chain9-fixture";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, STILL, until, userTurn } from "./sql-session-lease-fixture";

/** By when a write whose first lease check stalls settles: one bound, the resend, and slack. */
const SETTLE_BY_MS = 7_500;

/** How long the first row keeps a `COMMIT`'s answer: past the bound, with slack for the bound's timer. */
const PAST_BOUND_MS = LEASE_REPLY_BOUND_MS + 750;

/** The entry each row writes and counts in the stored session. */
const MARKER = "reply bound journal write kept once";

/** One statement the store sent once armed: on which reservation (-1: not on a reserved connection), and its values. */
interface Sent {
	readonly reservation: number;
	readonly query: string;
	readonly values: readonly unknown[];
}

/** The statements of one message the store sent: a PostgreSQL simple query of several has one part for each. */
function parts(query: string): string[] {
	return query.split(/;\s+/);
}

function isFencePart(leaseTable: string, part: string): boolean {
	return leaseTable !== "" && part.includes(leaseTable) && /FOR SHARE|LOCK IN SHARE MODE/i.test(part);
}

/** A part of the receipt gate or the receipt's result; the delete of released receipts names earlier requests. */
function isReceiptPart(part: string): boolean {
	return part.includes("_reqs") && !/^\s*DELETE\b/i.test(part) && !RELEASED_DELETE.test(part);
}

/** The request ids a receipt part names: written in (PostgreSQL's opening), or bound. */
function requestIdsOf(part: string, values: readonly unknown[]): string[] {
	const written = [...part.matchAll(/(?:request_id = |_reqs:', )'([0-9a-f]{32})'/g)].map(match => match[1] ?? "");
	const bound = values.filter((value): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value));
	return [...new Set([...written, ...bound])];
}

/** What one attempt of a fenced write sent on its reserved connection. */
interface Attempt {
	/** The request ids its receipt statements named. */
	readonly ids: string[];
	/** Whether its first receipt statement went before its lease check. */
	readonly gateFirst: boolean;
	/** The `COMMIT`s it sent. */
	readonly commits: number;
}

/**
 * Each attempt of a journal write: a reservation whose statements hold a lease check and a receipt statement, in the
 * order the store reserved them. A batch's staging writes are fenced writes with no receipt, and are not counted.
 */
function attemptsOf(db: LeaseDb, sent: readonly Sent[]): Attempt[] {
	const byReservation = new Map<number, Sent[]>();
	for (const statement of sent) {
		if (statement.reservation < 0) continue;
		const list = byReservation.get(statement.reservation) ?? [];
		list.push(statement);
		byReservation.set(statement.reservation, list);
	}
	const attempts: Attempt[] = [];
	for (const [, statements] of [...byReservation].sort(([a], [b]) => a - b)) {
		let position = 0;
		let firstReceipt = Number.POSITIVE_INFINITY;
		let firstFence = Number.POSITIVE_INFINITY;
		const ids = new Set<string>();
		let commits = 0;
		for (const { query, values } of statements) {
			if (/^\s*COMMIT\s*$/i.test(query)) commits++;
			const several = parts(query);
			for (const part of several) {
				if (isFencePart(db.leaseTable, part)) firstFence = Math.min(firstFence, position);
				if (isReceiptPart(part)) {
					firstReceipt = Math.min(firstReceipt, position);
					for (const id of requestIdsOf(part, several.length === 1 ? values : [])) ids.add(id);
				}
				position++;
			}
		}
		if (firstFence === Number.POSITIVE_INFINITY || firstReceipt === Number.POSITIVE_INFINITY) continue;
		attempts.push({ ids: [...ids], gateFirst: firstReceipt < firstFence, commits });
	}
	return attempts;
}

/** The store's client, recorded once armed; the first statement `keep` names has its answer kept until `release`. */
class Watch {
	armed = false;
	readonly sent: Sent[] = [];
	/** How many answers the row kept: at most one. */
	kept = 0;
	/** Reserved connections still open: the attempts left end with them. */
	open = 0;
	readonly reached = Promise.withResolvers<void>();
	#reservations = 0;

	constructor(
		readonly keep: (query: string, before: readonly string[]) => boolean,
		readonly release: () => Promise<void>,
	) {}

	#executor(reservation: number, target: SqlSessionStorageTransaction): SqlSessionStorageTransaction {
		const before: string[] = [];
		return {
			unsafe: async (query, values) => {
				const keep = this.armed && this.kept === 0 && this.keep(query, before);
				if (keep) this.kept++;
				before.push(query);
				if (this.armed) this.sent.push({ reservation, query, values: values ?? [] });
				const result = await target.unsafe(query, values);
				if (keep) {
					this.reached.resolve();
					await this.release();
				}
				return result;
			},
		};
	}

	wrap(client: SqlSessionStorageClient): SqlSessionStorageClient {
		const reserve = client.reserve?.bind(client);
		if (!reserve) throw new Error("UNKNOWN: the client has no reserve()");
		return {
			options: client.options,
			unsafe: (query, values) => this.#executor(-1, client).unsafe(query, values),
			transaction: work => client.transaction(transaction => work(this.#executor(-1, transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			reserve: async () => {
				const connection = await reserve();
				const reservation = this.#reservations++;
				this.open++;
				let ended = false;
				const end = () => {
					if (!ended) this.open--;
					ended = true;
				};
				return {
					...this.#executor(reservation, connection),
					release: async () => {
						try {
							await connection.release();
						} finally {
							end();
						}
					},
					close: async () => {
						try {
							await connection.close();
						} finally {
							end();
						}
					},
				};
			},
		};
	}
}

interface Session {
	db: LeaseDb;
	store: SqlSessionStorage;
	manager: SessionManager;
	file: string;
	/** The name of each persistence error the session's observers heard. */
	notices: string[];
}

/** A claimed session of a store whose client `watch` wraps, with one turn written before the row arms. */
async function openSession(
	cleanup: AsyncDisposableStack,
	adapter: "postgres" | "mysql",
	url: string,
	watch: Watch,
): Promise<Session> {
	const temp = TempDir.createSync("@omp-chain9-reply-bound-");
	cleanup.defer(() => temp.removeSync());
	useAgentDir(cleanup, temp.join("agent"));
	const db = await openLeaseDb(adapter, url);
	cleanup.defer(() => db[Symbol.asyncDispose]());
	const store = await db.open({ lease: STILL, poolMax: SESSION_SQL_POOL_MAX, wrap: client => watch.wrap(client) });
	const cwd = temp.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, SessionManager.getDefaultSessionDir(cwd, undefined, store), store, {
		suppressBreadcrumb: true,
	});
	cleanup.defer(() => manager.close().catch(() => undefined));
	const notices: string[] = [];
	manager.onPersistenceError(error => notices.push(error.name));
	manager.appendMessage(userTurn("before the row"));
	// A session of one user turn is a draft the store does not hold yet: put it on disk first.
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("UNKNOWN: the session has no file");
	if (!(await db.row(file))) throw new Error("UNKNOWN: the session's file is not in the store");
	return { db, store, manager, file, notices };
}

const KINDS = ["append", "batch"] as const;
type Kind = (typeof KINDS)[number];

/** The row's write of {@link MARKER}, as the store's caller makes it: its outcome, or the error's name. */
function write(manager: SessionManager, kind: Kind): Promise<string> {
	const sent =
		kind === "append"
			? (manager.appendMessage(userTurn(MARKER)), manager.flush())
			: manager.appendEntriesAtomically(() => manager.appendMessage(userTurn(MARKER)));
	return sent.then(
		() => "persisted",
		(error: Error) => `rejected: ${error.name}`,
	);
}

/** Let time pass with no timer of the row's own: `until` polls the clock. */
function elapse(ms: number): Promise<void> {
	const from = performance.now();
	return until(() => performance.now() - from >= ms, ms + 10_000, { what: `${ms} ms to pass` });
}

for (const { adapter, url } of LEASE_BACKENDS) {
	if (adapter === "sqlite") continue;
	const dialect = adapter as "postgres" | "mysql";
	for (const kind of KINDS) {
		it.skipIf(!url)(
			`keeps a journal ${kind} whose own COMMIT answers past its lease check's bound once, with one COMMIT, one done receipt and no lease timeout (${adapter})`,
			async () => {
				// If this regresses, the bound gives up on a write whose COMMIT it handed over: the caller hears a
				// lease timeout for a write that landed, or the write is sent again.
				await using cleanup = new AsyncDisposableStack();
				// The lease table's name, once the session's store is open.
				const lease = { table: "" };
				const watch = new Watch(
					(query, before) =>
						/^\s*COMMIT\s*$/i.test(query) &&
						before.some(sent => parts(sent).some(part => isFencePart(lease.table, part))) &&
						before.some(sent => parts(sent).some(isReceiptPart)),
					() => elapse(PAST_BOUND_MS),
				);
				const session = await openSession(cleanup, dialect, url ?? "", watch);
				lease.table = session.db.leaseTable;
				const { store, manager, file, notices } = session;
				watch.armed = true;
				const result = await write(manager, kind);
				watch.armed = false;
				await until(() => watch.open === 0, 10_000, { what: "the store's connections to go back" });
				if (watch.kept === 0) throw new Error("UNKNOWN: the store sent no COMMIT of a fenced journal write");
				const attempts = attemptsOf(session.db, watch.sent);
				const ids = [...new Set(attempts.flatMap(attempt => attempt.ids))];
				const held = await receipts(session.db);
				const sessionId = manager.getSessionId();
				expect({
					result,
					attempts: attempts.length,
					commits: attempts.map(attempt => attempt.commits),
					requests: ids.length,
					receipt: ids.length === 1 ? held.get(ids[0] ?? "") : undefined,
					stored: count((await session.db.row(file))?.content, MARKER),
					notices,
					leaseRows: (await session.db.leases(sessionId)).length,
					claimLost: store.sessionClaimLost?.(sessionId),
				}).toEqual({
					result: "persisted",
					attempts: 1,
					commits: [1],
					requests: 1,
					receipt: "done",
					stored: 1,
					notices: [],
					leaseRows: 1,
					claimLost: false,
				});
			},
			35_000,
		);

		it.skipIf(!url)(
			`resends a journal ${kind} whose lease check stalls on its first connection alone as a second attempt of the same request, its receipt gate first (${adapter})`,
			async () => {
				// If this regresses, the resend is a new request, which no receipt of the first attempt answers, or
				// its receipt gate runs after the lease check, outside what the bound covers.
				await using cleanup = new AsyncDisposableStack();
				// The lease table's name, once the session's store is open.
				const lease = { table: "" };
				const go = Promise.withResolvers<void>();
				// The lease check of the journal write's transaction: one whose receipt gate went before it (on PostgreSQL's
				// append, in the same message). A batch's staging writes are fenced too, with no receipt.
				const watch = new Watch(
					(query, before) =>
						parts(query).some(part => isFencePart(lease.table, part)) &&
						[...before, query].some(sent => parts(sent).some(isReceiptPart)),
					() => go.promise,
				);
				const session = await openSession(cleanup, dialect, url ?? "", watch);
				lease.table = session.db.leaseTable;
				const { store, manager, file, notices } = session;
				watch.armed = true;
				const written = write(manager, kind);
				let settled = false;
				void written.finally(() => {
					settled = true;
				});
				let inTime = false;
				try {
					await Promise.race([
						watch.reached.promise,
						written.then(outcome => {
							throw new Error(`UNKNOWN: the write ${outcome} before its lease check ran`);
						}),
					]);
					inTime = await until(() => settled, SETTLE_BY_MS + 1_000, { what: "the write to settle" }).then(
						() => true,
						() => false,
					);
				} finally {
					go.resolve();
				}
				const result = await written;
				watch.armed = false;
				await until(() => watch.open === 0, 10_000, { what: "the store's connections to go back" });
				const attempts = attemptsOf(session.db, watch.sent);
				const ids = [...new Set(attempts.flatMap(attempt => attempt.ids))];
				const held = await receipts(session.db);
				const sessionId = manager.getSessionId();
				expect({
					result,
					inTime,
					kept: watch.kept,
					idsPerAttempt: attempts.map(attempt => attempt.ids.length),
					requests: ids.length,
					gateFirst: attempts.map(attempt => attempt.gateFirst),
					commits: attempts.map(attempt => attempt.commits),
					receipt: ids.length === 1 ? held.get(ids[0] ?? "") : undefined,
					stored: count((await session.db.row(file))?.content, MARKER),
					notices,
					leaseRows: (await session.db.leases(sessionId)).length,
					claimLost: store.sessionClaimLost?.(sessionId),
				}).toEqual({
					result: "persisted",
					inTime: true,
					kept: 1,
					idsPerAttempt: [1, 1],
					requests: 1,
					gateFirst: [true, true],
					commits: [0, 1],
					receipt: "done",
					stored: 1,
					notices: [],
					leaseRows: 1,
					claimLost: false,
				});
			},
			35_000,
		);
	}
}
