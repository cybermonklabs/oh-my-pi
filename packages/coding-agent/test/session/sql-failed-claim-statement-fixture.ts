/**
 * A database whose claim statement for one session fails rather than answers, for the cases of a resume under such a
 * claim. PostgreSQL gets a database whose default is `default_transaction_read_only = on`, which refuses every write
 * (the store must then run with table creation off, as `OMP_SESSION_SQL_CREATE_TABLE=0` runs the CLI); MySQL gets a
 * CHECK constraint on the lease table that refuses the lease row of that session's id only. PostgreSQL's store refuses
 * to start on a lease table with a constraint of that kind, so each engine has the fault it can carry. Each fault is
 * shown to be real when it is put on: a lease row of the session's id cannot be inserted, and on MySQL a lease row of
 * another id still can.
 *
 * The database is one of its own on the server under the CLI's default table names ({@link cliDatabase}), with every
 * table the store uses already made, the lease table too.
 */
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { cliDatabase } from "./sql-session-lease-fixture";

export type FaultKind = Exclude<SqlSessionStorageAdapter, "sqlite">;

export interface FaultyDatabase extends AsyncDisposable {
	readonly kind: FaultKind;
	/** The URL of the database, as the stores under test and the CLI's DSN file name it. */
	readonly dsn: string;
	/** What the database's refusal of the faulted lease row says, as a store or the refusal of a resume words it. */
	readonly fault: RegExp;
	/** Store `body` at `file`, through a store that claims nothing. Before {@link deny} on PostgreSQL. */
	seed(file: string, body: string): Promise<void>;
	/** Put the fault on for the lease row of `sessionId`, and show it is real. */
	deny(sessionId: string): Promise<void>;
	/** The stored content of `file`, `null` when the table holds no row for it. */
	read(file: string): Promise<string | null>;
	/** How many lease rows `sessionId` has. */
	leaseRows(sessionId: string): Promise<number>;
	[Symbol.asyncDispose](): Promise<void>;
}

const LEASES = "omp_session_leases";
const FILES = "omp_session_files";

export async function faultyDatabase(kind: FaultKind, url: string): Promise<FaultyDatabase> {
	await using setup = new AsyncDisposableStack();
	const db = await cliDatabase(kind, url);
	setup.defer(() => db[Symbol.asyncDispose]());
	const placeholder = (index: number): string => (kind === "postgres" ? `$${index}` : "?");
	const insertLease = (client: InstanceType<typeof SQL>, sessionId: string) =>
		client.unsafe(
			`INSERT INTO ${LEASES} (session_id, holder, host, pid, acquired_at, heartbeat_at) ` +
				`VALUES (${placeholder(1)}, 'probe', 'local', 1, 1, 1)`,
			[sessionId],
		);
	// The tables, the lease table too, made by a store that claims sessions (with table creation on).
	{
		const client = new SQL(db.dsn);
		try {
			const store = await SqlSessionStorage.create({ client, claims: true });
			await store.drain();
		} finally {
			await client.end();
		}
	}
	const owned = setup.move();
	const fault = kind === "postgres" ? /read-only|read_only/ : /deny_one/;
	return {
		kind,
		dsn: db.dsn,
		fault,
		async seed(file, body) {
			const client = new SQL(db.dsn);
			try {
				const store = await SqlSessionStorage.create({ client, claims: false });
				await store.writeText(file, body);
				await store.drain();
			} finally {
				await client.end();
			}
		},
		async deny(sessionId) {
			if (kind === "postgres") {
				const name = new URL(db.dsn).pathname.slice(1);
				await db.sql.unsafe(`ALTER DATABASE ${name} SET default_transaction_read_only = on`);
			} else {
				// A UUID: nothing in it can end the literal.
				if (!/^[0-9a-f-]+$/i.test(sessionId)) throw new Error(`not a session id: ${sessionId}`);
				await db.sql.unsafe(`ALTER TABLE ${LEASES} ADD CONSTRAINT deny_one CHECK (session_id <> '${sessionId}')`);
				const other = Bun.randomUUIDv7();
				await insertLease(db.sql, other);
				await db.sql.unsafe(`DELETE FROM ${LEASES} WHERE session_id = ${placeholder(1)}`, [other]);
			}
			// A connection made from now on, as a store's is, cannot insert the session's lease row.
			const probe = new SQL(db.dsn);
			let refused: unknown;
			try {
				await insertLease(probe, sessionId);
			} catch (error) {
				refused = error;
			} finally {
				await probe.end();
			}
			if (!(refused instanceof Error) || !fault.test(refused.message)) {
				throw new Error(`the fault is not on: inserting the lease row of ${sessionId} gave ${String(refused)}`);
			}
		},
		async read(file) {
			const [row] = (await db.sql.unsafe(`SELECT content FROM ${FILES} WHERE path = ${placeholder(1)}`, [
				file,
			])) as Array<{ content: unknown }>;
			if (!row) return null;
			const parts = (await db.sql.unsafe(
				`SELECT content FROM ${FILES}_parts WHERE path = ${placeholder(1)} ORDER BY start_offset`,
				[file],
			)) as Array<{ content: unknown }>;
			return String(row.content) + parts.map(part => String(part.content)).join("");
		},
		async leaseRows(sessionId) {
			const rows = (await db.sql.unsafe(`SELECT holder FROM ${LEASES} WHERE session_id = ${placeholder(1)}`, [
				sessionId,
			])) as unknown[];
			return rows.length;
		},
		async [Symbol.asyncDispose]() {
			await owned.disposeAsync();
		},
	};
}
