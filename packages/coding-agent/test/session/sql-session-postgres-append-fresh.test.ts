/**
 * PostgreSQL's append statement (`DialectQueries.pgAppend` in sql-session-storage.ts) reads the bytes before an append
 * that lands inside the header window from its snapshot, and counts them only when that snapshot holds the version of
 * the session row the statement updated (`fresh`); otherwise it answers `stale` and the store counts them again after
 * the row's lock. The first case races two stores on one file that holds a title slot: each appends a session header, the
 * appender's (naming Y) after the other store's (naming X), so the file's header names X. The appender's snapshot
 * holds the version before the other store's update, whose `xmax` is a MultiXact (that update, while a third
 * transaction held a key-share lock), and that MultiXact's number is the transaction ID of the appending savepoint:
 * MultiXact IDs and transaction IDs are counted apart, so a test of `xmax` against that ID takes the old version for
 * the one the statement updated, reads the title slot alone before its bytes, and gives the file Y. The case brings
 * the two counters together itself: it makes MultiXacts until their counter is ahead of the transaction counter, then
 * uses transaction IDs one by one until the appender's next ID is that number. The second case appends a header while
 * another transaction holds a key-share lock of the session row and nothing else writes it: the snapshot holds the
 * version the statement updated, whose `xmax` is a MultiXact too, so the statement's own count is right and the store
 * counts nothing again.
 *
 * Both run where `OMP_TEST_SQL_POSTGRES_URL` names a server. Making the MultiXacts costs time in proportion to how far
 * the server's transaction counter is ahead of its MultiXact counter, so the first case runs only when that is at most
 * `OMP_TEST_PG_MULTIXACT_ADVANCE_MAX` (default 1,000,000), and its title says why when it does not: a long-lived
 * shared server is millions ahead, and this case would leave its MultiXact counter there.
 */
import { expect, it } from "bun:test";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { useAgentDir } from "../helpers/settings-test-state";
import { type GatedClient, gatedClient, type LeaseDb, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const PG = process.env.OMP_TEST_SQL_POSTGRES_URL;
const ADVANCE_MAX = Number(process.env.OMP_TEST_PG_MULTIXACT_ADVANCE_MAX ?? 1_000_000);
/** Transactions per round of {@link advanceMultiXacts}: a round makes one MultiXact for each pair of them. */
const LOCKERS = 48;
const PAIRS = (LOCKERS * (LOCKERS - 1)) / 2;
/** Transaction IDs the case may use between reading the counters and making the MultiXact it aligns with. */
const MARGIN = 64;
const ATTEMPTS = 4;

/** `to - from` for two 32-bit counters (transaction IDs or MultiXact IDs), which wrap. */
function ahead(from: number, to: number): number {
	const d = (to - from + 2 ** 32) % 2 ** 32;
	return d >= 2 ** 31 ? d - 2 ** 32 : d;
}

/**
 * The server's counters, read through `seed` (a table of the store's login holding rows `0` to {@link PAIRS}):
 * `xid` is a transaction ID this read used, so the next one is `xid + 1` when nothing else takes one; `multi` is
 * the number of a MultiXact it made, two transactions' key-share locks of row 0.
 */
async function counters(dsn: string, seed: string): Promise<{ xid: number; multi: number }> {
	const one = new SQL({ url: dsn, max: 1 });
	const two = new SQL({ url: dsn, max: 1 });
	try {
		await one.unsafe("BEGIN");
		await one.unsafe(`SELECT i FROM ${seed} WHERE i = 0 FOR KEY SHARE`);
		await two.unsafe("BEGIN");
		await two.unsafe(`SELECT i FROM ${seed} WHERE i = 0 FOR KEY SHARE`);
		const [row] = await two.unsafe(
			`SELECT xmax::text AS multi, pg_current_xact_id()::xid::text AS xid FROM ${seed} WHERE i = 0`,
		);
		await one.unsafe("COMMIT");
		await two.unsafe("COMMIT");
		return { xid: Number(row.xid), multi: Number(row.multi) };
	} finally {
		await Promise.all([one.close(), two.close()]);
	}
}

/**
 * Make `rounds` × {@link PAIRS} MultiXacts with `rounds` × {@link LOCKERS} transaction IDs. In each round every
 * transaction takes a key-share lock of the rows of the pairs it belongs to, so each row's second lock makes a
 * MultiXact of that pair. A transaction reuses a MultiXact it made for the same members, so each needs a pair of its own.
 */
async function advanceMultiXacts(dsn: string, seed: string, rounds: number): Promise<void> {
	// Row `i + 1` of the seed is pair `i`; each transaction locks the rows of the pairs it is in.
	const pairs: Array<[number, number]> = [];
	for (let a = 0; a < LOCKERS; a++) for (let b = a + 1; b < LOCKERS; b++) pairs.push([a, b]);
	const rowsOf = Array.from({ length: LOCKERS }, (_unused, n) =>
		pairs.flatMap(([a, b], i) => (a === n || b === n ? [i + 1] : [])),
	);
	const lockers = rowsOf.map(() => new SQL({ url: dsn, max: 1 }));
	try {
		for (let round = 0; round < rounds; round++) {
			await Promise.all(
				lockers.map(async (locker, n) => {
					await locker.unsafe("BEGIN");
					await locker.unsafe(
						`SELECT count(*) FROM (SELECT i FROM ${seed} WHERE i = ANY (CAST($1 AS integer[])) ORDER BY i FOR KEY SHARE) AS s`,
						[rowsOf[n]],
					);
				}),
			);
			await Promise.all(lockers.map(locker => locker.unsafe("COMMIT")));
		}
	} finally {
		await Promise.all(lockers.map(locker => locker.close()));
	}
}

/** Create the seed table {@link counters} and {@link advanceMultiXacts} lock, run `body`, and drop it. */
async function withSeed<T>(dsn: string, seed: string, body: () => Promise<T>): Promise<T> {
	const admin = new SQL({ url: dsn, max: 1 });
	try {
		await admin.unsafe(`CREATE TABLE ${seed} (i integer PRIMARY KEY) WITH (autovacuum_enabled = off)`);
		await admin.unsafe(`INSERT INTO ${seed} SELECT generate_series(0, ${PAIRS})`);
		return await body();
	} finally {
		await admin.unsafe(`DROP TABLE IF EXISTS ${seed}`);
		await admin.close();
	}
}

/** Why the case cannot bring the counters together within its bound, read before it runs; `undefined` when it can. */
const skipReason = PG
	? await withSeed(PG, `pgfresh_probe_${process.pid}`, () => counters(PG, `pgfresh_probe_${process.pid}`)).then(
			({ xid, multi }) => {
				const need = ahead(multi, xid) + MARGIN;
				return need > ADVANCE_MAX
					? `skipped: the server's transaction counter (${xid}) is ${need - MARGIN} ahead of its MultiXact counter (${multi}), over OMP_TEST_PG_MULTIXACT_ADVANCE_MAX=${ADVANCE_MAX}`
					: need < -ADVANCE_MAX
						? `skipped: the server's MultiXact counter (${multi}) is ${-need} ahead of its transaction counter (${xid}), over OMP_TEST_PG_MULTIXACT_ADVANCE_MAX=${ADVANCE_MAX}`
						: undefined;
			},
		)
	: "skipped: OMP_TEST_SQL_POSTGRES_URL is not set";

const TITLE = serializeTitleSlot({ title: "Raced", source: "user", updatedAt: "2026-12-30T00:00:00.000Z" });
const X = "01a2bd54-0000-7000-8000-00000000000a";
const Y = "01a2bd54-0000-7000-8000-00000000000b";
const header = (id: string): string =>
	`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-30T00:00:00.000Z", cwd: "/fresh" })}\n`;

/**
 * A client of `db` that records the statements it sends into `sent`: `IdQueries.newlinesBefore` (ending `AS newlines`)
 * is the store's own count of the bytes before an append, which it runs when the append statement answers `stale`.
 */
function recording(client: SqlSessionStorageClient, sent: string[]): SqlSessionStorageClient {
	const record = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe: (query, values) => {
			sent.push(query);
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => record(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(record(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, record),
	};
}

/** The recounts among the statements sent after the first `from`. */
const recountsOf = (sent: string[], from: number): number =>
	sent.slice(from).filter(query => query.trimEnd().endsWith(" AS newlines")).length;

/** The session row's id row in `db`, `undefined` for none. */
async function idRowOf(db: LeaseDb, path: string): Promise<string | undefined> {
	const [row] = await db.sql(`SELECT session_id FROM ${db.table}_ids WHERE path = @1`, [path]);
	return row ? String(row.session_id) : undefined;
}

it.skipIf(skipReason !== undefined)(
	`FRESH postgres: an append whose snapshot holds an older version of the session row, whose xmax is a MultiXact numbered as the appending savepoint's transaction, counts the bytes before it again and keeps the id row the header gives${skipReason ? ` (${skipReason})` : ""}`,
	async () => {
		await using db = await openLeaseDb("postgres", PG as string);
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, db.dir.join("agent"));
		const sent: string[] = [];
		// The appender, whose statements are recorded.
		const a = await db.open({ claims: false, wrap: client => recording(client, sent) });
		const seed = `${db.table}_mx`;
		const attempts: Array<Record<string, unknown>> = [];
		let judged: { content?: string; idRow?: string; recounts: number } | undefined;
		await withSeed(db.dsn, seed, async () => {
			for (let attempt = 0; attempt < ATTEMPTS && !judged; attempt++) {
				const path = `/sessions/--fresh--/2026-12-30T00-00-00-00${attempt}Z_${X}.jsonl`;
				const aw = a.openWriter(path);
				await aw.append(TITLE);
				await a.drain();
				// The other store opens after the title slot is stored, as a second process would find the file.
				let gate!: GatedClient;
				const w = await db.open({
					claims: false,
					wrap: client => {
						gate = gatedClient(client, /^COMMIT$/, "before");
						return gate.client;
					},
				});
				const ww = w.openWriter(path);
				// 1. MultiXacts until their counter is ahead of the transaction counter by MARGIN.
				const before = await counters(db.dsn, seed);
				const need = ahead(before.multi + 1, before.xid + 1) + MARGIN;
				const rounds = need > 0 ? Math.ceil(need / (PAIRS - LOCKERS)) : 0;
				await advanceMultiXacts(db.dsn, seed, rounds);
				// 2. A key-share lock of the session row while the other store appends the header: its update makes the
				// old version's `xmax` a MultiXact of the lock and the update. The other store waits before its COMMIT.
				const locker = new SQL({ url: db.dsn, max: 1 });
				let multi: number;
				let members: Array<{ xid: string; mode: string }>;
				let appending: Promise<void> | undefined;
				try {
					await locker.unsafe("BEGIN");
					await locker.unsafe(`SELECT 1 FROM ${db.table} WHERE path = $1 FOR KEY SHARE`, [path]);
					gate.close();
					const wrote = ww.append(header(X)).then(() => w.drain());
					await gate.paused();
					await locker.unsafe("COMMIT");
					const rows = await db.sql(
						`SELECT r.xmax::text AS multi, m.xid::text AS xid, m.mode AS mode FROM ${db.table} AS r, ` +
							"pg_get_multixact_members(r.xmax) AS m WHERE r.path = @1",
						[path],
					);
					multi = Number(rows[0]?.multi);
					members = rows.map(row => ({ xid: String(row.xid), mode: String(row.mode) }));
					const updater = members.find(member => member.mode === "nokeyupd" || member.mode === "upd");
					if (!updater || !members.some(member => member.mode === "keysh")) {
						throw new Error(
							`FRESH: the old version's xmax ${multi} is no MultiXact of a key-share lock and an update: ${JSON.stringify(members)}`,
						);
					}
					// 3. The appender's append, which waits for the other store's lock of the session row.
					const [holder] = await db.sql(
						"SELECT pid FROM pg_locks WHERE locktype = 'transactionid' AND transactionid = CAST(@1 AS xid) AND granted",
						[updater.xid],
					);
					const sentBefore = sent.length;
					appending = aw.append(header(Y)).then(() => a.drain());
					// A lock wait on the server sends the client no event to await, so the case polls for it.
					let waited = false;
					for (const deadline = Date.now() + 10_000; !waited && Date.now() < deadline; await Bun.sleep(5)) {
						const [row] = await db.sql(
							"SELECT count(*) AS n FROM pg_stat_activity WHERE CAST(@1 AS integer) = ANY (pg_blocking_pids(pid))",
							[holder?.pid ?? null],
						);
						waited = Number(row?.n) > 0;
					}
					if (!waited) throw new Error("FRESH: the appender's statement never waited for the other store's lock");
					// 4. Transaction IDs until the appender's next ones are `multi - 1` (its transaction) and `multi` (its
					// savepoint, which writes the session row's new version).
					let xid = Number((await db.sql("SELECT pg_current_xact_id()::xid::text AS x"))[0]?.x);
					let burned = 1;
					while (ahead(xid, multi) > 2) {
						xid = Number((await db.sql("SELECT pg_current_xact_id()::xid::text AS x"))[0]?.x);
						burned++;
					}
					gate.open();
					await wrote;
					await appending;
					appending = undefined;
					const [{ xmin }] = (await db.sql(`SELECT xmin::text AS xmin FROM ${db.table} WHERE path = @1`, [
						path,
					])) as [{ xmin: string }];
					const outcome = {
						content: (await db.row(path))?.content,
						idRow: await idRowOf(db, path),
						recounts: recountsOf(sent, sentBefore),
					};
					const aligned = Number(xmin) === multi;
					attempts.push({
						before,
						rounds,
						multi,
						members,
						burned,
						lastXid: xid,
						savepointXid: Number(xmin),
						aligned,
						...outcome,
					});
					if (aligned) judged = outcome;
				} finally {
					gate.open();
					await appending?.catch(() => undefined);
					await locker.close();
				}
			}
		});
		console.log(`FRESH ${JSON.stringify(attempts)}`);
		if (!judged)
			throw new Error(
				`FRESH: no attempt in ${ATTEMPTS} wrote the new version with the MultiXact's number: ${JSON.stringify(attempts)}`,
			);
		expect(judged).toEqual({ content: TITLE + header(X) + header(Y), idRow: X, recounts: 1 });
	},
	120_000,
);

it.skipIf(!PG)(
	"FRESH postgres: an append while another transaction holds a key-share lock of the session row, which leaves the version it updated a MultiXact xmax, counts the bytes before it in the statement and gives the header its id row",
	async () => {
		// The snapshot holds the version the statement updated, so the statement's own count is right, and the store
		// counts nothing again. A test of `xmax` against the savepoint's ID takes the MultiXact for a newer writer and
		// counts again, unless the two counters happen to meet (the case above).
		await using db = await openLeaseDb("postgres", PG as string);
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, db.dir.join("agent"));
		const sent: string[] = [];
		let gate!: GatedClient;
		const a = await db.open({
			claims: false,
			wrap: client => {
				gate = gatedClient(recording(client, sent), /^COMMIT$/, "before");
				return gate.client;
			},
		});
		const path = `/sessions/--fresh--/2026-12-30T00-00-00-000Z_${X}.jsonl`;
		const aw = a.openWriter(path);
		await aw.append(TITLE);
		await a.drain();
		const locker = new SQL({ url: db.dsn, max: 1 });
		let appending: Promise<void> | undefined;
		try {
			await locker.unsafe("BEGIN");
			await locker.unsafe(`SELECT 1 FROM ${db.table} WHERE path = $1 FOR KEY SHARE`, [path]);
			const sentBefore = sent.length;
			gate.close();
			appending = aw.append(header(X)).then(() => a.drain());
			await gate.paused();
			// Before the appender commits, the version it updated is the one other transactions see.
			const members = await db.sql(
				`SELECT r.xmax::text AS multi, m.mode AS mode FROM ${db.table} AS r, ` +
					"pg_get_multixact_members(r.xmax) AS m WHERE r.path = @1",
				[path],
			);
			gate.open();
			await appending;
			appending = undefined;
			await locker.unsafe("COMMIT");
			const [{ xmin }] = (await db.sql(`SELECT xmin::text AS xmin FROM ${db.table} WHERE path = @1`, [path])) as [
				{ xmin: string },
			];
			const modes = members.map(row => String(row.mode)).sort();
			const outcome = {
				// The version the appender updated holds a MultiXact of the key-share lock and the update.
				multixact: modes.includes("keysh") && modes.some(mode => mode === "nokeyupd" || mode === "upd"),
				content: (await db.row(path))?.content,
				idRow: await idRowOf(db, path),
				recounts: recountsOf(sent, sentBefore),
			};
			console.log(
				`FRESH_KEYSHARE ${JSON.stringify({ multi: members[0]?.multi, modes, savepointXid: xmin, ...outcome })}`,
			);
			expect(outcome).toEqual({ multixact: true, content: TITLE + header(X), idRow: X, recounts: 0 });
		} finally {
			gate.open();
			await appending?.catch(() => undefined);
			await locker.close();
		}
	},
	60_000,
);
