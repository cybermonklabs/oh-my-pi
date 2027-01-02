/**
 * A claim whose header read waits for a pool connection (the pool's one connection is held by the test) past the
 * claim's bound: the server runs none of the claim's statements once the pool frees, after the bound gave up.
 * `#claimHeads` says: "Under `bound`, nothing is sent once the bound gave up". On MySQL the header read used to take
 * the pool's connection late and the server answered its `SELECT` after the bound gave up; it now reserves the
 * connection under the bound, as PostgreSQL does.
 *
 * The wrapper records when each statement's answer ARRIVES (`doneAt`). The pool has one connection and the test holds
 * it, so a statement answered after the test frees it ran on the server after that moment, whenever the store handed
 * it to the driver. Control: the test frees the connection before the bound ends; the claim's statements then run on
 * that connection and are seen as late in the same way, and the lease row exists.
 */
import { type ReservedSQL, SQL } from "bun";
import { expect, it } from "bun:test";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
	type SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { toError } from "@oh-my-pi/pi-utils";

const ID = "0196f0d2-6b1e-7c4a-9f3e-2d5a8b7c6e44";
const FILE = `/sessions/p/2026-12-29T07-00-00-000Z_${ID}.jsonl`;
/** The acquire's wait: the claim's lock bound. The bound gives up one grace (1 s) later. */
const WAIT_MS = 1_000;
/** By when the claim the bound gave up on is refused while the pool stays full: the wait, the grace, and slack. */
const REFUSED_BY_MS = WAIT_MS + 1_000 + 1_500;

const SERVERS: Array<{ adapter: "postgres" | "mysql"; url: string | undefined }> = [
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];

interface Done {
	reservation?: number;
	calledAt: number;
	doneAt: number;
	query: string;
	ok: boolean;
}

function wrapClient(client: SQL, done: Done[]): SqlSessionStorageClient {
	let nextReservation = 0;
	const exec = (
		executor: SqlSessionStorageTransaction,
		query: string,
		values?: unknown[],
		reservation?: number,
	): Promise<SqlSessionStorageResult> => {
		const calledAt = performance.now();
		const flat = query.replace(/\s+/g, " ").slice(0, 100);
		return executor.unsafe(query, values).then(
			rows => {
				done.push({ reservation, calledAt, doneAt: performance.now(), query: flat, ok: true });
				return rows;
			},
			(err: unknown) => {
				done.push({ reservation, calledAt, doneAt: performance.now(), query: flat, ok: false });
				throw err;
			},
		);
	};
	return {
		options: client.options,
		unsafe: (query, values) => exec(client, query, values),
		transaction: work =>
			client.transaction(transaction => work({ unsafe: (query, values) => exec(transaction, query, values) })),
		async reserve() {
			const connection = await client.reserve();
			const reservation = nextReservation++;
			return {
				unsafe: (query: string, values?: unknown[]) => exec(connection, query, values, reservation),
				release: () => connection.release(),
				close: () => connection.close(),
			};
		},
	};
}

async function dropTables(client: SQL, adapter: "postgres" | "mysql", table: string): Promise<void> {
	// The table names are this file's own identifiers, never input.
	const made = (await client.unsafe(
		adapter === "postgres"
			? `SELECT tablename FROM pg_tables WHERE tablename LIKE '${table}%'`
			: `SELECT table_name AS tablename FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE '${table}%'`,
	)) as Array<{ tablename: string }>;
	for (const { tablename } of made) {
		await client.unsafe(
			adapter === "postgres"
				? `DROP TABLE IF EXISTS "${tablename}" CASCADE`
				: `DROP TABLE IF EXISTS \`${tablename}\``,
		);
	}
}

for (const { adapter, url } of SERVERS) {
	for (const late of [true, false]) {
		it.skipIf(!url)(
			late
				? `L2: a claim given up on while it waits for the pool's connection sends nothing of its own later (${adapter})`
				: `L2 control: a claim whose pool connection frees inside its bound runs its statements on it (${adapter})`,
			async () => {
				const table = `omp_r7l2_${process.pid}_${Date.now().toString(36)}`;
				const client = new SQL(url ?? "", { max: 1 });
				const done: Done[] = [];
				const storage = await SqlSessionStorage.create({
					client: wrapClient(client, done),
					table,
					leaseTable: `${table}_leases`,
					claims: true,
				});
				let blocker: ReservedSQL | undefined;
				let release: unknown;
				try {
					const atStartUp = done.length;
					blocker = await client.reserve();
					const started = performance.now();
					let settledAt: number | undefined;
					let outcome = "pending";
					const acquire = storage.acquireSessionClaim?.(ID, FILE, { waitMs: WAIT_MS }).then(
						value => {
							outcome = value ? "held" : "refused (null)";
							settledAt = performance.now() - started;
							release = value;
						},
						(err: unknown) => {
							outcome = `rejected: ${toError(err).message}`;
							settledAt = performance.now() - started;
						},
					);
					if (!acquire) throw new Error("UNKNOWN: the store has no acquireSessionClaim");
					if (late) {
						while (settledAt === undefined && performance.now() - started < 10_000) await Bun.sleep(25);
						if (settledAt === undefined)
							throw new Error("UNKNOWN: the acquire did not settle while the pool was full");
					} else await Bun.sleep(300);
					const freedAt = performance.now();
					const answeredWhileFull = done.filter(
						entry => entry.doneAt <= freedAt && entry.calledAt >= started,
					).length;
					blocker.release();
					blocker = undefined;
					await Promise.race([acquire, Bun.sleep(8_000)]);
					await Bun.sleep(3_000);
					const later = done.filter(entry => entry.doneAt > freedAt && !/^UPDATE /i.test(entry.query));
					const show = (entry: Done): string =>
						`${Math.round(entry.calledAt - started)}->${Math.round(entry.doneAt - started)} ms ${entry.ok ? "ok" : "err"}: ${entry.query}`;
					const ranLater = later.map(show);
					// A claim this store's own bound gave up on is refused, and that refusal releases the claim:
					// the release's lock read and its delete name this store's lease token, and they are its
					// clean-up of a row the attempt may yet write, not a statement of the claim (see acquire()).
					const byTheStoresToken = (query: string): boolean =>
						/holder = /i.test(query) && /^\s*(SELECT holder|DELETE)/i.test(query);
					// On PostgreSQL that delete runs in a transaction of its own, on a reservation of its own, so
					// the transaction's envelope — its BEGIN, the store's `pg_settings` read, the statement
					// timeout it sets and its COMMIT — belongs to the release as much as the delete does. A
					// reservation that issued no holder-scoped delete keeps every statement it sent.
					const releaseReservations = new Set(
						later
							.filter(
								entry =>
									entry.reservation !== undefined &&
									/^DELETE FROM /i.test(entry.query) &&
									byTheStoresToken(entry.query),
							)
							.map(entry => entry.reservation),
					);
					const isReleaseScaffold = (entry: Done): boolean =>
						adapter === "postgres" &&
						releaseReservations.has(entry.reservation) &&
						/^(BEGIN |SELECT setting, reset_val FROM pg_settings |SET LOCAL statement_timeout = |COMMIT$)/i.test(
							entry.query,
						);
					const claimRanLater = later
						.filter(entry => !byTheStoresToken(entry.query) && !isReleaseScaffold(entry))
						.map(show);
					const [{ n }] = (await client.unsafe(
						adapter === "postgres"
							? `SELECT count(*)::int AS n FROM "${table}_leases"`
							: `SELECT count(*) AS n FROM \`${table}_leases\``,
					)) as Array<{ n: number }>;
					console.info(
						JSON.stringify({
							adapter,
							late,
							outcome,
							settledAt: settledAt === undefined ? null : Math.round(settledAt),
							freedAt: Math.round(freedAt - started),
							atStartUp,
							answeredWhileFull,
							ranLater,
							leaseRows: Number(n),
						}),
					);
					if (atStartUp === 0) throw new Error("UNKNOWN: the wrapper saw no statement of the store's start-up");
					if (answeredWhileFull !== 0)
						throw new Error("UNKNOWN: a claim statement was answered while the test held the pool's connection");
					if (late)
						expect({
							outcome,
							refusedInTime:
								settledAt !== undefined && settledAt <= REFUSED_BY_MS
									? "within the bound"
									: `${settledAt === undefined ? "never" : Math.round(settledAt)} ms`,
							claimRanLater,
							leaseRows: Number(n),
						}).toEqual({
							outcome: "refused (null)",
							refusedInTime: "within the bound",
							claimRanLater: [],
							leaseRows: 0,
						});
					else
						expect({ ranSomething: ranLater.length > 0, leaseRows: Number(n), outcome }).toEqual({
							ranSomething: true,
							leaseRows: 1,
							outcome: "held",
						});
				} finally {
					blocker?.release();
					if (typeof release === "function") release();
					await storage.releaseHeldClaims?.();
					await storage.drain().catch(() => undefined);
					await dropTables(client, adapter, table).catch(() => undefined);
					await client.end();
				}
			},
			40_000,
		);
	}
}
