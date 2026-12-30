/**
 * Id-table invariants across SQL and Redis, including refused writes, index variants and races.
 * One backend set per run: OMP_TEST_SQL_POSTGRES_URL, OMP_TEST_SQL_MYSQL_URL, OMP_TEST_REDIS_URL.
 * Knobs: RV3_ROUNDS (natural races, default 400), RV3_FUZZ (fuzz bodies, default 3000).
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import * as storage_ from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseTitleSlotLine, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { RedisClient, SQL } from "bun";
import { type LeaseDb, openLeaseDb, reserveWrapped } from "./sql-session-lease-fixture";

const PG = process.env.OMP_TEST_SQL_POSTGRES_URL;
/**
 * The same database as `PG` with a superuser, when it is set. One index case marks an index invalid, which
 * writes `pg_catalog.pg_index`, and the store's login is documented as no superuser
 * (`postgres-left-settings.test.ts`). Without this URL that one case is skipped with its reason.
 */
const PG_ADMIN = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL;
const MY = process.env.OMP_TEST_SQL_MYSQL_URL;
const RD = process.env.OMP_TEST_REDIS_URL;
const ROUNDS = Number(process.env.RV3_ROUNDS ?? 400);
const FUZZ = Number(process.env.RV3_FUZZ ?? 3000);

const sid = (n: number): string => `01a1f600-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const DIR = "/sessions/--rv3--";
const sessionPath = (n: number): string =>
	`${DIR}/2026-12-05T00-00-00-${String(n % 1000).padStart(3, "0")}Z_${sid(n)}.jsonl`;
const header = (id: string, extra: Record<string, unknown> = {}): string =>
	`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-05T00:00:00.000Z", cwd: "/rv", ...extra })}\n`;
const turn = (text: string): string =>
	`${JSON.stringify({ type: "message", id: "m0000000", parentId: null, timestamp: "2026-12-05T00:00:01.000Z", message: { role: "user", content: text, timestamp: 1 } })}\n`;
const TITLE = serializeTitleSlot({ title: "Titled", source: "user", updatedAt: "2026-12-05T00:00:02.000Z" });

let agentDir: TempDir | undefined;
let agentCleanup: AsyncDisposableStack;
beforeEach(() => {
	agentCleanup = new AsyncDisposableStack();
	agentDir = agentCleanup.adopt(TempDir.createSync("@rv-m2r3-"), dir => dir.removeSync());
	useAgentDir(agentCleanup, agentDir.path());
});
afterEach(async () => {
	await agentCleanup.disposeAsync();
	agentDir = undefined;
});

type Pred = (query: string) => boolean;
interface Tap {
	readonly client: SqlSessionStorageClient;
	readonly log: string[];
	/** Every statement, whole. */
	readonly sent: string[];
	before(pred: Pred, run: () => Promise<void>): void;
	after(pred: Pred, run: () => Promise<void>): void;
	capture(pred: Pred): { query?: string; values?: unknown };
}

/**
 * `client`, logging each statement and error, with one-shot hooks before or after a matching statement. With
 * `flushStatsOnCommit` (PostgreSQL 15 and later), each transaction asks its backend, on its own connection and
 * unlogged, to flush its pending statistics at its next chance (`pg_stat_force_next_flush()`) just before its
 * `COMMIT`. The backend takes that chance as it goes idle after the `COMMIT`, before it reports ready for the next
 * statement, so `pg_stat_user_tables` holds the transaction's counts once the store's write returns. Without it a
 * backend flushes them as it goes idle only when a second has passed since its last flush, else up to ten seconds
 * later (pgstat.c, PGSTAT_MIN_INTERVAL and PGSTAT_IDLE_INTERVAL).
 */
function tap(client: SqlSessionStorageClient, name: string, { flushStatsOnCommit = false } = {}): Tap {
	const log: string[] = [];
	const sent: string[] = [];
	const befores: Array<{ pred: Pred; run: () => Promise<void> }> = [];
	const afters: Array<{ pred: Pred; run: () => Promise<void> }> = [];
	const captures: Array<{ pred: Pred; into: { query?: string; values?: unknown } }> = [];
	// Every predicate sees every statement (some count what they saw); the first that matches fires, once.
	const take = (hooks: Array<{ pred: Pred; run: () => Promise<void> }>, query: string) => {
		const [hook] = hooks.filter(candidate => candidate.pred(query));
		if (hook) hooks.splice(hooks.indexOf(hook), 1);
		return hook;
	};
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			const before = take(befores, query);
			if (before) await before.run();
			for (const c of captures) if (c.pred(query)) Object.assign(c.into, { query, values });
			sent.push(query);
			log.push(`${name}> ${query.replace(/\s+/g, " ").slice(0, 150)}`);
			let result: Awaited<ReturnType<SqlSessionStorageTransaction["unsafe"]>>;
			try {
				if (flushStatsOnCommit && query === "COMMIT")
					await executor.unsafe("SELECT pg_catalog.pg_stat_force_next_flush()", []);
				result = await executor.unsafe(query, values);
			} catch (err) {
				const e = err as { message?: string; errno?: unknown; code?: unknown };
				log.push(`${name}! errno=${String(e.errno)} ${String(e.message).slice(0, 150)}`);
				throw err;
			}
			const after = take(afters, query);
			if (after) await after.run();
			return result;
		},
	});
	return {
		log,
		sent,
		before: (pred, run) => befores.push({ pred, run }),
		after: (pred, run) => afters.push({ pred, run }),
		capture(pred) {
			const into: { query?: string; values?: unknown } = {};
			captures.push({ pred, into });
			return into;
		},
		client: {
			options: client.options,
			unsafe: (query, values) => exec(client).unsafe(query, values),
			transaction: callback => client.transaction(transaction => callback(exec(transaction))),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, exec),
		},
	};
}

async function tapped(
	db: LeaseDb,
	name: string,
	{ flushStatsOnCommit, ...options }: { claims?: boolean; createTable?: boolean; flushStatsOnCommit?: boolean } = {},
): Promise<{ s: SqlSessionStorage; t: Tap }> {
	let t: Tap | undefined;
	const s = await db.open({
		claims: false,
		...options,
		wrap: client => {
			t = tap(client, name, { flushStatsOnCommit });
			return t.client;
		},
	});
	return { s, t: t as Tap };
}

/** Statements of the fixture's tables that wait for a lock now. */
async function lockWaits(db: LeaseDb): Promise<number> {
	const query =
		db.adapter === "postgres"
			? "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE @1"
			: "SELECT count(*) AS n FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT' AND trx_query LIKE @1";
	const [row] = await db.sql(query, [`%${db.table}%`]);
	return Number(row?.n);
}
async function untilWaits(db: LeaseDb, count: number, ms = 8000): Promise<boolean> {
	for (const deadline = Date.now() + ms; Date.now() < deadline;) {
		if ((await lockWaits(db)) >= count) return true;
		await Bun.sleep(db.adapter === "postgres" ? 5 : 150);
	}
	return false;
}

type Row = [string, string];
async function idRows(db: LeaseDb): Promise<Row[]> {
	return (await db.sql(`SELECT path, session_id FROM ${db.table}_ids`))
		.map((row): Row => [String(row.path), String(row.session_id)])
		.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
/** What differs between the id rows and the rows the stored files call for. */
async function outOfStep(db: LeaseDb): Promise<string[]> {
	const rows = new Map(await idRows(db));
	const differ: string[] = [];
	const files = new Map<string, string | undefined>();
	for (const path of await db.paths()) files.set(path, storage_.storedSessionId((await db.row(path))?.content ?? ""));
	for (const path of new Set([...rows.keys(), ...files.keys()])) {
		const want = files.has(path) ? files.get(path) : "(no file)";
		const got = rows.get(path);
		if ((want ?? null) !== (got ?? null)) differ.push(`${path.slice(-40)} row=${got ?? null} file=${want ?? null}`);
	}
	return differ;
}

// ---- 1. PostgreSQL: a third store deletes or moves the file while a directory delete puts its row back ---------
for (const kind of ["unlink", "rename"] as const) {
	it.skipIf(!PG)(
		`PB3 postgres: a third store's ${kind} of a file whose row a directory delete puts back keeps rows in step`,
		async () => {
			await using db = await openLeaseDb("postgres", PG as string);
			const ids = `${db.table}_ids`;
			await (await db.open({ claims: false })).drain();
			const indexes = (await db.sql("SELECT indexname FROM pg_indexes WHERE tablename = @1", [ids])).map(r =>
				String(r.indexname),
			);
			const del = await tapped(db, "del");
			const w = await tapped(db, "w");
			const d2 = await tapped(db, "d2");
			const P = sessionPath(1);
			const stem = P.slice(0, -".jsonl".length);
			const X = `${stem}/Late.jsonl`;
			const Y = `${DIR}/moved.jsonl`;
			await del.s.writeText(P, header(sid(1)) + turn("p"));
			await del.s.writeText(`${stem}/One.jsonl`, header(sid(2)) + turn("one"));
			await del.s.drain();
			// An older build deleted X: its id row stays, no session row.
			await db.sql(`INSERT INTO ${ids} (path, session_id) VALUES (@1, @2)`, [X, sid(3)]);
			const wHolds = Promise.withResolvers<void>();
			const wGo = Promise.withResolvers<void>();
			w.t.after(
				q => new RegExp(`^INSERT INTO \\S*${ids}\\b`).test(q),
				async () => {
					wHolds.resolve();
					await wGo.promise;
				},
			);
			let writing: Promise<unknown> = Promise.resolve();
			del.t.before(
				q => new RegExp(`^DELETE FROM \\S*${ids}\\b`).test(q),
				async () => {
					writing = w.s.writeText(X, header(sid(4)) + turn("late")).then(
						() => "ok",
						e => String(e).slice(0, 120),
					);
					await wHolds.promise;
				},
			);
			let seenIdDelete = 0;
			let third: Promise<string> | undefined;
			let thirdWaited = false;
			del.t.before(
				q => {
					if (new RegExp(`^DELETE FROM \\S*${ids}\\b`).test(q)) {
						seenIdDelete++;
						return false;
					}
					return seenIdDelete > 0;
				},
				async () => {
					await d2.s.refresh();
					third = (kind === "unlink" ? d2.s.unlink(X) : d2.s.rename(X, Y)).then(
						() => "ok",
						e => String(e).slice(0, 120),
					);
					thirdWaited = await untilWaits(db, 1, 3000);
				},
			);
			const deleting = del.s.deleteSessionWithArtifacts(P).then(
				() => "ok",
				e => String(e).slice(0, 120),
			);
			await wHolds.promise;
			const delWaited = await untilWaits(db, 1, 5000);
			wGo.resolve();
			const results = { writing: await writing, deleting: await deleting, third: await third };
			await d2.s.drain().catch(() => undefined);
			const differ = await outOfStep(db);
			const state = {
				indexes,
				delWaited,
				thirdWaited,
				results,
				paths: (await db.paths()).map(p => p.slice(-30)),
				rows: (await idRows(db)).map(([p, i]) => [p.slice(-30), i.slice(-3)]),
				differ,
				delIds: del.t.log.filter(l => l.includes(ids)),
			};
			console.log(`PB3 ${kind} ${JSON.stringify(state)}`);
			expect(differ).toEqual([]);
		},
		60_000,
	);
}

// ---- 2. MySQL at READ COMMITTED: the same three-store race through the lock-and-recheck path --------------------
it.skipIf(!MY)(
	"MY3 mysql at READ COMMITTED: a third store's delete of a file whose row a directory delete puts back keeps rows in step",
	async () => {
		await using db = await openLeaseDb("mysql", MY as string);
		const ids = `${db.table}_ids`;
		const [before] = await db.sql("SELECT @@global.transaction_isolation AS level");
		await db.sql("SET GLOBAL TRANSACTION ISOLATION LEVEL READ COMMITTED");
		try {
			await (await db.open({ claims: false })).drain();
			const del = await tapped(db, "del");
			const w = await tapped(db, "w");
			const d2 = await tapped(db, "d2");
			const P = sessionPath(1);
			const stem = P.slice(0, -".jsonl".length);
			const X = `${stem}/Late.jsonl`;
			await del.s.writeText(P, header(sid(1)) + turn("p"));
			await del.s.writeText(`${stem}/One.jsonl`, header(sid(2)) + turn("one"));
			await del.s.drain();
			await db.sql(`INSERT INTO ${ids} (path, session_id) VALUES (@1, @2)`, [X, sid(3)]);
			let wrote = "not run";
			del.t.before(
				q => new RegExp(`^SELECT path, session_id FROM \\S*${ids}\\b.*FOR UPDATE`).test(q),
				async () => {
					wrote = await w.s.writeText(X, header(sid(4)) + turn("late")).then(
						() => "ok",
						e => String(e).slice(0, 120),
					);
				},
			);
			let lockedRow = false;
			let third: Promise<string> | undefined;
			let thirdWaited = false;
			del.t.before(
				q => {
					if (new RegExp(`^SELECT path, session_id FROM \\S*${ids}\\b.*FOR UPDATE`).test(q)) lockedRow = true;
					return lockedRow && new RegExp(`^SELECT path FROM ${db.table} WHERE path IN`).test(q);
				},
				async () => {
					await d2.s.refresh();
					third = d2.s.unlink(X).then(
						() => "ok",
						e => String(e).slice(0, 120),
					);
					thirdWaited = await untilWaits(db, 1, 3000);
				},
			);
			const deleting = await del.s.deleteSessionWithArtifacts(P).then(
				() => "ok",
				e => String(e).slice(0, 120),
			);
			const results = { wrote, deleting, third: await third };
			await d2.s.drain().catch(() => undefined);
			const differ = await outOfStep(db);
			console.log(
				`MY3 ${JSON.stringify({ results, thirdWaited, paths: (await db.paths()).map(p => p.slice(-30)), rows: (await idRows(db)).map(([p, i]) => [p.slice(-30), i.slice(-3)]), differ, delIds: del.t.log.filter(l => l.includes(ids)) })}`,
			);
			expect(differ).toEqual([]);
		} finally {
			await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${String(before?.level).replace("-", " ")}`);
		}
	},
	60_000,
);

// ---- 3. Natural races: a directory delete against a write under it, a new file or one at an older row's path ----
const NAT_CASES = [
	{ name: "postgres with the C index", adapter: "postgres" as const, url: PG, cIndex: true },
	{ name: "postgres without the C index", adapter: "postgres" as const, url: PG, cIndex: false },
	{ name: "mysql at READ COMMITTED", adapter: "mysql" as const, url: MY, isolation: "READ COMMITTED" },
	{ name: "mysql at REPEATABLE READ", adapter: "mysql" as const, url: MY, isolation: "REPEATABLE READ" },
];
const NAT_ONLY = process.env.RV3_NAT_ONLY;
for (const c of NAT_CASES) {
	for (const older of [false, true]) {
		it.skipIf(!c.url || (NAT_ONLY !== undefined && !c.name.startsWith(NAT_ONLY)))(
			`NAT ${c.name}, ${older ? "at the path of an older id row" : "a new file"}: a directory delete racing a write under it`,
			async () => {
				await using db = await openLeaseDb(c.adapter, c.url as string);
				const ids = `${db.table}_ids`;
				const [before] = c.isolation ? await db.sql("SELECT @@global.transaction_isolation AS level") : [];
				if (c.isolation) await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${c.isolation}`);
				try {
					await (await db.open({ claims: false })).drain();
					if (c.adapter === "postgres" && !c.cIndex)
						await db.sql(`DROP INDEX IF EXISTS ${`${ids}_cpath`.slice(0, 63)}`);
					const deleter = await db.open({ claims: false });
					const writer = await db.open({ claims: false });
					const tally = { kept: 0, gone: 0, missing: 0, extra: 0, wrongId: 0, corrupt: 0, leftoverKept: 0 };
					const errors: Record<string, number> = {};
					const firsts: unknown[] = [];
					for (let round = 0; round < ROUNDS; round++) {
						const P = `${DIR}/2026-12-05T00-00-00-${String(round % 1000).padStart(3, "0")}Z_${sid(10_000 + round)}.jsonl`;
						const stem = P.slice(0, -".jsonl".length);
						const X = `${stem}/Back.jsonl`;
						const body = header(sid(20_000 + round)) + turn("x");
						await deleter.writeText(P, header(sid(10_000 + round)) + turn("p"));
						await deleter.writeText(`${stem}/Old.jsonl`, header(sid(30_000 + round)) + turn("old"));
						await deleter.drain();
						if (older)
							await db.sql(`INSERT INTO ${ids} (path, session_id) VALUES (@1, @2)`, [X, sid(40_000 + round)]);
						const deleting = deleter.deleteSessionWithArtifacts(P).then(
							() => undefined,
							(err: unknown) => err,
						);
						// A real race of two servers' transactions: no event marks a point inside the delete.
						await Bun.sleep(round % 5);
						const writing = writer.writeText(X, body).then(
							() => undefined,
							(err: unknown) => err,
						);
						for (const err of await Promise.all([deleting, writing])) {
							if (!err) continue;
							const e = err as { errno?: unknown; message?: string };
							const key = `${String(e.errno)} ${String(e.message).slice(0, 70)}`;
							errors[key] = (errors[key] ?? 0) + 1;
						}
						await writer.drain().catch(() => undefined);
						await deleter.drain().catch(() => undefined);
						const row = await db.row(X);
						const [idRow] = await db.sql(`SELECT session_id FROM ${ids} WHERE path = @1`, [X]);
						const id = idRow ? String(idRow.session_id) : undefined;
						if (row) {
							tally.kept++;
							if (row.content !== body) {
								tally.corrupt++;
								if (firsts.length < 3)
									firsts.push({ round, corrupt: row.content.length, byteLen: row.byteLen, id });
							} else if (id === undefined) {
								tally.missing++;
								if (firsts.length < 3) firsts.push({ round, missing: X.slice(-40) });
							} else if (id !== sid(20_000 + round)) tally.wrongId++;
						} else {
							tally.gone++;
							if (id === sid(40_000 + round)) tally.leftoverKept++;
							else if (id !== undefined) {
								tally.extra++;
								if (firsts.length < 3) firsts.push({ round, extra: id });
							}
						}
						await writer.refresh();
						if (row) await writer.unlink(X).catch(() => undefined);
						await db.sql(`DELETE FROM ${ids} WHERE path = @1`, [X]);
					}
					console.log(
						`NAT ${c.name} older=${older} ${JSON.stringify({ rounds: ROUNDS, ...tally, errors, firsts })}`,
					);
					expect({
						missing: tally.missing,
						extra: tally.extra,
						wrongId: tally.wrongId,
						corrupt: tally.corrupt,
					}).toEqual({
						missing: 0,
						extra: 0,
						wrongId: 0,
						corrupt: 0,
					});
				} finally {
					if (c.isolation) {
						await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${String(before?.level).replace("-", " ")}`);
					}
				}
			},
			900_000,
		);
	}
}

// ---- 4. The C index: which index the delete takes its range by, and the shape the shared stores' migration makes ---
it.skipIf(!PG)(
	"SHAPE postgres: the id table and indexes the store makes equal the shared stores' migration statements",
	async () => {
		await using db = await openLeaseDb("postgres", PG as string);
		const ids = `${db.table}_ids`;
		await (await db.open({ claims: false })).drain();
		const shape = async () => ({
			columns: await db.sql(
				"SELECT column_name, data_type, is_nullable, column_default, collation_name FROM information_schema.columns WHERE table_name = @1 ORDER BY ordinal_position",
				[ids],
			),
			indexes: (
				await db.sql("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = @1 ORDER BY indexname", [ids])
			).map(r => `${String(r.indexname)}: ${String(r.indexdef)}`.replaceAll(db.table, "omp_session_files")),
			constraints: (
				await db.sql(
					"SELECT conname, contype, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = to_regclass(@1) ORDER BY conname",
					[ids],
				)
			).map(
				r => `${String(r.conname).replaceAll(db.table, "omp_session_files")} ${String(r.contype)} ${String(r.def)}`,
			),
		});
		const store = await shape();
		await db.sql(`DROP TABLE ${ids}`);
		// The shared stores' migration statements on the id table, with this fixture's table name.
		await db.sql(`CREATE TABLE IF NOT EXISTS ${ids} (path TEXT PRIMARY KEY, session_id TEXT NOT NULL)`);
		await db.sql(`CREATE INDEX IF NOT EXISTS ${db.table}_sid ON ${ids} (session_id)`);
		await db.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ids}_cpath ON ${ids} (path COLLATE "C")`);
		const infra = await shape();
		console.log(`SHAPE ${JSON.stringify({ store, infra })}`);
		expect(store).toEqual(infra);
	},
);

const INVALID_C_INDEX = "an invalid C index on path";
for (const invalidOnly of [false, true]) {
	it.skipIf(!PG || (invalidOnly && !PG_ADMIN))(
		invalidOnly
			? `CIDX postgres: ${INVALID_C_INDEX} (requires OMP_TEST_SQL_POSTGRES_ADMIN_URL)`
			: "CIDX postgres: the index a directory delete takes the id rows' range by",
		async () => {
			const variants: Array<[string, (db: LeaseDb, ids: string) => Promise<void>]> = [
				["the store's own <table>_ids_cpath", async () => {}],
				[
					"the shared stores' migration statements",
					async (db, ids) => {
						await db.sql(`DROP TABLE ${ids}`);
						await db.sql(`CREATE TABLE IF NOT EXISTS ${ids} (path TEXT PRIMARY KEY, session_id TEXT NOT NULL)`);
						await db.sql(`CREATE INDEX IF NOT EXISTS ${db.table}_sid ON ${ids} (session_id)`);
						await db.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ids}_cpath ON ${ids} (path COLLATE "C")`);
					},
				],
				["no index on path in C", async () => {}],
				[
					"a C index on session_id",
					async (db, ids) =>
						void (await db.sql(`CREATE INDEX ${ids}_rv_x ON public.${ids} (session_id COLLATE "C")`)),
				],
				[
					"a C index on path with a predicate",
					async (db, ids) =>
						void (await db.sql(`CREATE INDEX ${ids}_rv_x ON public.${ids} (path COLLATE "C") WHERE path <> ''`)),
				],
				[
					"a C index on an expression of path",
					async (db, ids) =>
						void (await db.sql(`CREATE INDEX ${ids}_rv_x ON public.${ids} ((lower(path)) COLLATE "C")`)),
				],
				[
					"a POSIX index on path",
					async (db, ids) =>
						void (await db.sql(`CREATE INDEX ${ids}_rv_x ON public.${ids} (path COLLATE "POSIX")`)),
				],
				[
					"a hash index on path",
					async (db, ids) => void (await db.sql(`CREATE INDEX ${ids}_rv_x ON public.${ids} USING hash (path)`)),
				],
				[
					"a C index on path with text_pattern_ops",
					async (db, ids) =>
						void (await db.sql(`CREATE INDEX ${ids}_rv_x ON public.${ids} (path COLLATE "C" text_pattern_ops)`)),
				],
				[
					INVALID_C_INDEX,
					async (db, ids) => {
						await db.sql(`CREATE INDEX ${ids}_rv_x ON public.${ids} (path COLLATE "C")`);
						if (!PG_ADMIN) throw new Error("CIDX requires OMP_TEST_SQL_POSTGRES_ADMIN_URL");
						await using admin = new SQL(PG_ADMIN, { max: 1 });
						const rows = await admin.unsafe(
							"UPDATE pg_catalog.pg_index AS i SET indisvalid = false " +
								"WHERE i.indexrelid = pg_catalog.to_regclass($1) AND i.indrelid = pg_catalog.to_regclass($2) " +
								"RETURNING i.indisvalid",
							[`public.${ids}_rv_x`, `public.${ids}`],
						);
						expect(rows.length).toBe(1);
						expect(rows[0]?.indisvalid).toBe(false);
					},
				],
				[
					"a two-column C index led by path",
					async (db, ids) =>
						void (await db.sql(`CREATE INDEX ${ids}_rv_x ON public.${ids} (path COLLATE "C", session_id)`)),
				],
				[
					"a DESC C index on path",
					async (db, ids) =>
						void (await db.sql(`CREATE INDEX ${ids}_rv_x ON public.${ids} (path COLLATE "C" DESC)`)),
				],
				[
					"the path column itself in C",
					async (db, ids) => void (await db.sql(`ALTER TABLE ${ids} ALTER COLUMN path TYPE text COLLATE "C"`)),
				],
			];
			const runnable = variants.filter(([name]) => (name === INVALID_C_INDEX) === invalidOnly);
			const results: unknown[] = [];
			for (const [name, setup] of runnable) {
				await using db = await openLeaseDb("postgres", PG as string);
				const ids = `${db.table}_ids`;
				await (await db.open({ claims: false })).drain();
				if (name !== "the store's own <table>_ids_cpath")
					await db.sql(`DROP INDEX IF EXISTS ${`${ids}_cpath`.slice(0, 63)}`);
				await setup(db, ids);
				let opened = "ok";
				const st = await tapped(db, "s", { createTable: false }).catch((err: unknown) => {
					opened = String(err).slice(0, 220);
					return undefined;
				});
				if (!st) {
					expect(["a C index on path with a predicate", "a C index on an expression of path"]).toContain(name);
					expect(opened).toContain("on an expression or with a predicate");
					results.push({ name, opened });
					continue;
				}
				const P = sessionPath(1);
				const stem = P.slice(0, -".jsonl".length);
				await st.s.writeText(P, header(sid(1)) + turn("p"));
				await st.s.writeText(`${stem}/One.jsonl`, header(sid(2)) + turn("one"));
				await st.s.writeText(`${stem}/deep/Two.jsonl`, TITLE + header(sid(3)) + turn("two"));
				await st.s.drain();
				for (const path of [
					`${stem}/Gone.jsonl`,
					`${stem}/deep/Gone.jsonl`,
					`${stem} x/Kept.jsonl`,
					`${stem}0/Kept.jsonl`,
				]) {
					await db.sql(`INSERT INTO ${ids} (path, session_id) VALUES (@1, @2)`, [path, sid(9)]);
				}
				const from = st.t.sent.length;
				await st.s.deleteSessionWithArtifacts(P);
				await st.s.drain();
				const statements = st.t.sent.slice(from).filter(q => q.includes(ids));
				const scans: string[] = [];
				const planner = new SQL({ url: db.dsn, max: 1 });
				try {
					for (const query of statements) {
						const plan = await planner.begin(async t => {
							await t.unsafe("SET LOCAL enable_seqscan = off");
							return (await t.unsafe(`EXPLAIN (GENERIC_PLAN) ${query}`)) as Array<{ "QUERY PLAN": string }>;
						});
						const text = plan.map(r => r["QUERY PLAN"]).join(" | ");
						if (new RegExp(`Seq Scan on ${ids}\\b`).test(text))
							scans.push(`${query.slice(0, 90)} => ${text.slice(0, 160)}`);
					}
				} finally {
					await planner.end();
				}
				const range = [
					"the store's own <table>_ids_cpath",
					"the shared stores' migration statements",
					"a two-column C index led by path",
					"a DESC C index on path",
					"the path column itself in C",
				].includes(name);
				expect(statements.some(query => query.includes('COLLATE "C" >='))).toBe(range);
				const remaining = (await idRows(db)).map(([file]) => file).sort();
				expect(remaining).toEqual(
					[
						`${stem} x/Kept.jsonl`,
						`${stem}0/Kept.jsonl`,
						...(range ? [] : [`${stem}/Gone.jsonl`, `${stem}/deep/Gone.jsonl`]),
					].sort(),
				);
				expect(scans).toEqual([]);
				results.push({
					name,
					opened,
					range: statements.some(q => q.includes('COLLATE "C" >=')),
					left: (await idRows(db)).map(([p]) => p.slice(stem.length - 4)),
					idTableScans: scans,
				});
			}
			console.log(`CIDX ${JSON.stringify(results, null, 1)}`);
		},
		120_000,
	);
}

// ---- 5. The PostgreSQL append statement's answer on the bytes before it, replayed in transactions the test opens ---
// PostgreSQL's append is one statement (`DialectQueries.pgAppend` in sql-session-storage.ts). It returns no newline
// count any more: it counts the newlines of the bytes before the append itself, from its snapshot, and uses that count
// only when the snapshot holds the version of the session row its upsert (`grown`) updated, the one whose `xmax` is the
// `xmin` of the version `grown` wrote (`fresh`). It answers `stale` (not `fresh`) for bytes inside the header window,
// and the store then counts those bytes again after the row's lock, in a statement of its own
// (`IdQueries.newlinesBefore`, which ends `AS newlines`; `#pgAppendRows` runs `#idRowOfAppend` on `stale`).
/** How the append statement starts (`DialectQueries.pgAppend`). */
const PG_APPEND_HEAD = "WITH size AS MATERIALIZED (";
/** The append statement with the id row rule: the variant that answers `stale` and `undecided`. */
const isPgAppend: Pred = query => query.startsWith(PG_APPEND_HEAD) && query.includes(" AS undecided");
/** The store's own count of the bytes before an append (`IdQueries.newlinesBefore`). */
const isNewlinesBefore: Pred = query => query.trimEnd().endsWith(" AS newlines");
/** Whether a backend that the backend `holder` blocks waits now; with `waiter`, only whether that backend does. */
async function blockedBy(db: LeaseDb, holder: number, waiter?: number): Promise<boolean> {
	const [row] = await db.sql(
		"SELECT count(*) AS n FROM pg_stat_activity WHERE CAST(@1 AS integer) = ANY (pg_blocking_pids(pid)) " +
			"AND (CAST(@2 AS integer) IS NULL OR pid = CAST(@2 AS integer))",
		[holder, waiter ?? null],
	);
	return Number(row?.n) > 0;
}
/** Poll `check` until it holds or `ms` pass. A lock wait on the server sends the client no event to await. */
async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
	for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(5)) if (await check()) return true;
	return false;
}
/** One row of the append statement, as `#pgAppendRows` reads it. */
interface AppendAnswer {
	size: number | null;
	byte_len: number | null;
	locked: unknown;
	stale: boolean | null;
	undecided: boolean | null;
}
it.skipIf(!PG)(
	"XMAX postgres: the append statement's stale answer, which decides whether its own newline count stands, under a second append, a savepoint, a released savepoint's lock, its own row lock, a key-share lock and a concurrent update; the appends update the session row as HOT updates",
	async () => {
		await using db = await openLeaseDb("postgres", PG as string);
		const st = await tapped(db, "a", { flushStatsOnCommit: true });
		const captured = st.t.capture(isPgAppend);
		const P = sessionPath(7);
		const LAST = '{"n":19}\n';
		const stats = async () => {
			const [row] = await db.sql(
				"SELECT n_tup_upd AS upd, n_tup_hot_upd AS hot FROM pg_stat_user_tables WHERE relname = @1",
				[db.table],
			);
			if (!row) throw new Error(`XMAX: pg_stat_user_tables has no row for ${db.table}`);
			return { upd: Number(row.upd), hot: Number(row.hot) };
		};
		await st.s.writeText(P, '{"type":"note"}\n');
		await st.s.drain();
		const sentBefore = st.t.sent.length;
		const stats0 = await stats();
		const w = st.s.openWriter(P);
		for (let i = 0; i < 20; i++) await w.append(`{"n":${i}}\n`);
		await w.close();
		await st.s.drain();
		const stats1 = await stats();
		const appended = st.t.sent.slice(sentBefore);
		const { query, values } = captured;
		if (query === undefined || !Array.isArray(values)) {
			const heads = [...new Set(appended.map(q => q.replace(/\s+/g, " ").slice(0, 40)))];
			throw new Error(
				`XMAX: captured no append statement (one that starts "${PG_APPEND_HEAD}" and answers undecided) in the ${appended.length} statements of 20 appends; they start: ${JSON.stringify(heads)}`,
			);
		}
		// The statement captured last is the last append's: it carries that line and nothing else.
		expect(values.filter(v => typeof v === "string" && v.startsWith('{"n":'))).toEqual([LAST]);
		const appendStatements = appended.filter(isPgAppend).length;
		const stored = await db.row(P);
		if (!stored) throw new Error(`XMAX: ${P} has no row after the appends`);
		// Each append took one statement and one update of the session row. The update sets `byte_len` and `mtime_ms`,
		// which no index of the table holds (its indexes are on `path`), and the row is alone on its page, so PostgreSQL
		// makes each one a HOT update.
		expect({
			appendStatements,
			updates: stats1.upd - stats0.upd,
			hotUpdates: stats1.hot - stats0.hot,
			ownCounts: appended.filter(isNewlinesBefore).length,
			newlines: stored.content.split("\n").length - 1,
		}).toEqual({ appendStatements: 20, updates: 20, hotUpdates: 20, ownCounts: 0, newlines: 21 });

		const before = stored.byteLen;
		const len = Buffer.byteLength(LAST);
		// What the statement answers for the bytes it appends again at the end of the file (`DialectQueries.pgAppend`):
		// `size` is null with no size check (this store claims no sessions, so `@expected` is null); `byte_len` is the
		// grown size; `locked` is null with no blob hashes; the bytes land inside the header window, so `stale` is
		// `NOT fresh`; `undecided` comes from the header step, which runs only for a fresh snapshot of bytes that
		// hold fewer than two newlines, and these hold 21, so it is null either way.
		const answer = (stale: boolean, nth = 1): AppendAnswer => ({
			size: null,
			byte_len: before + nth * len,
			locked: null,
			stale,
			undecided: null,
		});
		const conn = new SQL({ url: db.dsn, max: 1 });
		const other = new SQL({ url: db.dsn, max: 1 });
		class Rollback extends Error {
			constructor(readonly out: AppendAnswer[]) {
				super("rollback");
			}
		}
		let replayPid: number | undefined;
		// Every replay rolls back. An error of the statement, or of its setup, fails the case.
		const replay = async (setup: (t: SQL) => Promise<void>, times = 1): Promise<AppendAnswer[]> => {
			try {
				await conn.begin(async t => {
					const tx = t as unknown as SQL;
					replayPid = Number((await tx.unsafe("SELECT pg_backend_pid() AS pid"))[0].pid);
					// A lock wait the setup does not expect fails the replay rather than the case's timeout.
					await tx.unsafe("SET LOCAL lock_timeout = '10s'");
					await setup(tx);
					const out: AppendAnswer[] = [];
					for (let k = 0; k < times; k++) {
						const rows = (await tx.unsafe(query, values)) as Array<Record<string, unknown>>;
						if (rows.length !== 1) throw new Error(`XMAX: the append statement returned ${rows.length} rows`);
						const [row] = rows as [Record<string, unknown>];
						out.push({
							size: row.size === null ? null : Number(row.size),
							byte_len: row.byte_len === null ? null : Number(row.byte_len),
							locked: row.locked,
							stale: row.stale as boolean | null,
							undecided: row.undecided as boolean | null,
						});
					}
					throw new Rollback(out);
				});
			} catch (err) {
				if (err instanceof Rollback) return err.out;
				throw err;
			}
			throw new Error("XMAX: a replay committed");
		};
		/** `other` holds the session row with `lock` until `release()`, then runs `then` and commits. */
		const hold = async (lock: "FOR KEY SHARE" | "FOR UPDATE", then?: (t: SQL) => Promise<void>) => {
			const held = Promise.withResolvers<number>();
			const release = Promise.withResolvers<void>();
			const holding = other.begin(async t => {
				const tx = t as unknown as SQL;
				const pid = Number((await tx.unsafe("SELECT pg_backend_pid() AS pid"))[0].pid);
				await tx.unsafe(`SELECT 1 FROM ${db.table} WHERE path = $1 ${lock}`, [P]);
				held.resolve(pid);
				await release.promise;
				await then?.(tx);
			});
			holding.catch(err => held.reject(err));
			const holder = await held.promise;
			return {
				holder,
				async release(): Promise<void> {
					release.resolve();
					await holding;
				},
			};
		};
		const results: Record<string, AppendAnswer[]> = {};
		let storeOwnCounts = -1;
		let storeRow: { content: string; byteLen: number } | undefined;
		try {
			// The statement's own update: the old version's `xmax` is the transaction's ID, the new one's `xmin`.
			results.plain = await replay(async () => {});
			// The second sees the first's version, whose `xmax` its own update sets to the same ID.
			results.secondInSameTransaction = await replay(async () => {}, 2);
			// Both versions carry the savepoint's subtransaction ID, which is why the statement compares with the new
			// version's `xmin` and not `pg_current_xact_id()`, the top transaction's (`DialectQueries.pgAppend`).
			results.inSavepoint = await replay(async t => void (await t.unsafe("SAVEPOINT rv")));
			// A lock a released savepoint took is a lock of another subtransaction ID: PostgreSQL keeps it with the
			// update in a MultiXact (heapam.c, compute_new_xmax_infomask), so `xmax` is no transaction's ID: stale.
			results.afterReleasedSavepoint = await replay(async t => {
				await t.unsafe("SAVEPOINT rv");
				await t.unsafe(`SELECT 1 FROM ${db.table} WHERE path = $1 FOR UPDATE`, [P]);
				await t.unsafe("RELEASE SAVEPOINT rv");
			});
			// The transaction's own lock and its update share one ID: PostgreSQL keeps that one ID as `xmax`.
			results.afterOwnRowLock = await replay(
				async t => void (await t.unsafe(`SELECT byte_len FROM ${db.table} WHERE path = $1 FOR UPDATE`, [P])),
			);
			// Another transaction's key-share lock: the update's `xmax` becomes a MultiXact of both: stale.
			{
				const lock = await hold("FOR KEY SHARE");
				try {
					results.underForeignKeyShare = await replay(async () => {});
				} finally {
					await lock.release();
				}
			}
			// Another transaction updates the row and commits while the statement waits for its lock: the snapshot
			// holds the version that transaction updated, whose `xmax` is that transaction's ID: stale.
			{
				const lock = await hold("FOR UPDATE", async t => {
					await t.unsafe(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = $1`, [P]);
				});
				try {
					replayPid = undefined;
					const replaying = replay(async () => {});
					// The replay's own backend, blocked by the holder's: no other waiter on the server counts.
					const waited = await until(
						async () => replayPid !== undefined && (await blockedBy(db, lock.holder, replayPid)),
						5000,
					);
					if (!waited) throw new Error("XMAX: the replayed statement never waited for the holder's row lock");
					await lock.release();
					results.afterConcurrentUpdate = await replaying;
				} finally {
					await lock.release();
				}
			}
			// The store under the same race: its statement answers stale, so it counts the bytes again after the lock,
			// once (`#pgAppendRows`), and the file it stores is whole.
			{
				const ownBefore = st.t.sent.filter(isNewlinesBefore).length;
				const lock = await hold("FOR UPDATE", async t => {
					await t.unsafe(`UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = $1`, [P]);
				});
				const raced = st.s.openWriter(P);
				try {
					const appending = raced.append('{"n":"raced"}\n');
					if (!(await until(() => blockedBy(db, lock.holder), 5000)))
						throw new Error("XMAX: the store's append never waited for the holder's row lock");
					await lock.release();
					await appending;
				} finally {
					await lock.release();
					await raced.close();
				}
				await st.s.drain();
				storeOwnCounts = st.t.sent.filter(isNewlinesBefore).length - ownBefore;
				storeRow = await db.row(P);
			}
		} finally {
			await conn.end();
			await other.end();
		}
		console.log(
			`XMAX ${JSON.stringify({ appendStatements, stats: { before: stats0, after: stats1 }, storeOwnCounts, statement: query.slice(0, 120), results })}`,
		);
		expect(results).toEqual({
			plain: [answer(false)],
			secondInSameTransaction: [answer(false), answer(false, 2)],
			inSavepoint: [answer(false)],
			afterReleasedSavepoint: [answer(true)],
			afterOwnRowLock: [answer(false)],
			underForeignKeyShare: [answer(true)],
			afterConcurrentUpdate: [answer(true)],
		});
		const whole = `${stored.content}{"n":"raced"}\n`;
		expect({
			storeOwnCounts,
			storeRow: storeRow && { content: storeRow.content, byteLen: storeRow.byteLen },
		}).toEqual({
			storeOwnCounts: 1,
			storeRow: { content: whole, byteLen: Buffer.byteLength(whole) },
		});
	},
	60_000,
);

// ---- 6. MySQL at REPEATABLE READ: a delete of a path an older build emptied, with each statement logged ---------
it.skipIf(!MY)(
	"REPRO mysql at REPEATABLE READ: a delete of a path an older build emptied while another store writes it again",
	async () => {
		await using db = await openLeaseDb("mysql", MY as string);
		const ids = `${db.table}_ids`;
		await (await db.open({ claims: false })).drain();
		const del = await tapped(db, "del");
		const w = await tapped(db, "w");
		const session = sessionPath(1);
		const stem = session.slice(0, -".jsonl".length);
		const back = `${stem}/Back.jsonl`;
		const body = header(sid(5)) + turn("written again");
		await del.s.writeText(session, header(sid(1)) + turn("s"));
		await del.s.writeText(`${stem}/One.jsonl`, header(sid(2)) + turn("one"));
		await del.s.writeText(back, header(sid(3)) + turn("older"));
		await del.s.drain();
		await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [back]);
		await db.sql(`DELETE FROM ${db.table} WHERE path = @1`, [back]);
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		w.t.after(
			q => new RegExp(`^INSERT INTO \\S*${ids}\\b`).test(q),
			async () => {
				holding.resolve();
				await release.promise;
			},
		);
		let writing: Promise<string> = Promise.resolve("not started");
		del.t.before(
			q => new RegExp(`\\b${ids}\\b`).test(q),
			async () => {
				writing = w.s.writeText(back, body).then(
					() => "ok",
					e => String(e).slice(0, 120),
				);
				await Promise.race([holding.promise, untilWaits(db, 1, 3000)]);
			},
		);
		const deleting = del.s.unlink(back).then(
			() => "ok",
			e => String(e).slice(0, 120),
		);
		await Promise.race([holding.promise, deleting]);
		await untilWaits(db, 1, 3000);
		release.resolve();
		const results = { writing: await writing, deleting: await deleting };
		await w.s.drain().catch(() => undefined);
		await del.s.drain().catch(() => undefined);
		const row = await db.row(back);
		console.log(
			`REPRO ${JSON.stringify({ results, stored: row ? { length: row.content.length, byteLen: row.byteLen } : null, rows: (await idRows(db)).map(([p, i]) => [p.slice(-12), i.slice(-3)]) })}`,
		);
		console.log(`REPRO_LOG\n${[...del.t.log, "----", ...w.t.log].join("\n")}`);
		expect(row?.content).toBe(body);
	},
	60_000,
);

// ---- 7. Redis: after a refused command, an id read passes over each extra row, and no stored file lacks one -----
it.skipIf(!RD)(
	"R6X redis: after a refused write or delete, id reads find every stored file and pass over rows of files that are gone",
	async () => {
		const admin = new RedisClient(RD as string);
		const major = Number(/redis_version:(\d+)/.exec(String(await admin.send("INFO", ["server"])))?.[1]);
		const A = sid(0xa);
		const B = sid(0xb);
		const C = sid(0xc);
		const F = sid(0xf);
		const P0 = sessionPath(1);
		const P1 = sessionPath(2);
		const P2 = sessionPath(3);
		const P3 = sessionPath(4);
		const P4 = sessionPath(5);
		const append = async (s: RedisSessionStorage, path: string, line: string): Promise<void> => {
			const writer = s.openWriter(path);
			try {
				await writer.append(line);
			} finally {
				await writer.close().catch(() => undefined);
			}
		};
		const ops: Record<string, (s: RedisSessionStorage) => Promise<unknown>> = {
			write: s => s.writeText(P0, header(B) + turn("b")),
			writeNoId: s => s.writeText(P0, '{"type":"note"}\n'),
			staged: s => s.writeLinesAtomic(P0, [header(C), turn("c")]),
			appendAt0: s => append(s, P2, header(C)),
			appendCompletes: s => append(s, P3, header(F)),
			move: s => s.rename(P0, P4),
			replacingMove: s => s.rename(P1, P0),
			unlink: s => s.unlink(P0),
			deleteWithArtifacts: s => s.deleteSessionWithArtifacts(P0),
		};
		const commands = ["set", "append", "rename", "hset", "hdel", "zadd", "zrem", "del", "persist"];
		const tally = { cases: 0, refused: 0, missed: 0, goneReturned: 0, staleHints: 0, prefixMissed: 0, drift: 0 };
		const examples: string[] = [];
		try {
			for (const [name, op] of Object.entries(ops)) {
				for (const command of commands) {
					const prefix = `rv-m2r3-r6x:${crypto.randomUUID()}:`;
					const user = `rv3_${crypto.randomUUID().replaceAll("-", "")}`;
					// Disposed newest first when the case ends, each step whether or not one before it throws: the
					// limited client, then the user, then every key under the case's prefix. The key step is
					// registered before the seeding writes the first key, so a failed seed, user or deletion of the
					// user cannot leave the case's keys on the shared server.
					await using cleanup = new AsyncDisposableStack();
					cleanup.defer(async () => {
						const keys = (await admin.send("KEYS", [`${prefix}*`])) as string[];
						if (keys.length > 0) await admin.send("DEL", keys);
					});
					const seeding = await RedisSessionStorage.create({ client: admin, prefix });
					await seeding.writeText(P0, header(A) + turn("a"));
					await seeding.writeText(`${P0.slice(0, -".jsonl".length)}/Sub.jsonl`, header(sid(0x5)) + turn("sub"));
					await seeding.writeText(P1, header(B) + turn("p1"));
					await seeding.writeText(P3, TITLE);
					await seeding.drain();
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
					const secret = crypto.randomUUID();
					// Before SETUSER, so a user the server made before its reply failed is deleted too.
					cleanup.defer(async () => {
						await admin.send("ACL", ["DELUSER", user]);
					});
					await admin.send("ACL", ["SETUSER", user, "on", `>${secret}`, "~*", "+@all", `-${command}`]);
					const url = new URL(RD as string);
					url.username = user;
					url.password = secret;
					const limited = new RedisClient(url.toString());
					cleanup.defer(() => limited.close());
					const s = await RedisSessionStorage.create({ client: limited, prefix });
					await s.load({ paths: [P2, P3] });
					const failed = await op(s).then(
						() => false,
						error => {
							expect(String(error)).toMatch(/NOPERM|permission|ACL|The user executing the script can't/i);
							return true;
						},
					);
					await s.drain().catch(() => undefined);
					tally.cases++;
					if (failed) tally.refused++;
					const look = await RedisSessionStorage.create({ client: admin, prefix });
					const files = new Map<string, string | undefined>();
					for (const key of (await admin.send("KEYS", [`${prefix}file:*`])) as string[]) {
						files.set(key.slice(`${prefix}file:`.length), storage_.storedSessionId((await admin.get(key)) ?? ""));
					}
					const hash = (await admin.hgetall(`${prefix}ids`)) as Record<string, string>;
					const order = (await admin.send("ZRANGE", [`${prefix}id:`, "0", "-1"])) as string[];
					for (const [path, id] of files) {
						if (id === undefined) continue;
						if (!((await look.findPathsById(id)) ?? []).some(e => e.path === path)) {
							tally.missed++;
							examples.push(`${name} -${command}: id read misses ${path.slice(-12)}`);
						}
						if (!((await look.findPathsByIdPrefix(id.slice(0, 8))) ?? []).some(e => e.path === path))
							tally.prefixMissed++;
					}
					for (const id of new Set([...Object.values(hash), ...order])) {
						for (const entry of (await look.findPathsById(id)) ?? []) {
							if (!files.has(entry.path)) {
								tally.goneReturned++;
								examples.push(`${name} -${command}: id read returns gone ${entry.path.slice(-12)}`);
							} else if (files.get(entry.path) !== id) {
								tally.staleHints++;
								examples.push(
									`${name} -${command}: ${id.slice(-2)} returns ${entry.path.slice(-12)} whose header names ${String(files.get(entry.path)).slice(-2)}`,
								);
							}
						}
						const members = ((await admin.send("ZRANGE", [`${prefix}id:${id}`, "0", "-1"])) as string[]).sort();
						const byHash = Object.entries(hash)
							.filter(([, i]) => i === id)
							.map(([p]) => p)
							.sort();
						if (JSON.stringify(members) !== JSON.stringify(byHash) || !order.includes(id)) {
							tally.drift++;
							examples.push(`${name} -${command}: hash and set of ${id.slice(-2)} differ`);
						}
					}
				}
			}
		} finally {
			admin.close();
		}
		console.log(`R6X redis ${major} ${JSON.stringify({ ...tally, examples: examples.slice(0, 30) })}`);
		expect({ missed: tally.missed, goneReturned: tally.goneReturned }).toEqual({ missed: 0, goneReturned: 0 });
	},
	300_000,
);

// ---- 8. Fuzz: storedSessionHeader, the Lua HEADER copy (fill and append) and JSON.parse ------------------------
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The id row rule as the docs give it, read with JSON.parse on the file's UTF-8 bytes, without the store's code. */
function reference(head: string): { id: string | undefined } | undefined {
	const window = Buffer.from(head, "utf8").subarray(0, 64 * 1024);
	// The id-row rule excludes records nested more than 1,000 levels deep, matching the documented cjson cap.
	const nesting = (value: unknown): number =>
		typeof value === "object" && value !== null ? 1 + Math.max(0, ...Object.values(value).map(nesting)) : 0;
	const parse = (bytes: Buffer): unknown => {
		try {
			const value: unknown = JSON.parse(bytes.toString("utf8"));
			return nesting(value) > 1000 ? undefined : value;
		} catch {
			return undefined;
		}
	};
	const first = window.indexOf(10);
	if (first < 0) return undefined;
	const slot = parse(window.subarray(0, first)) as Record<string, unknown> | undefined;
	const isSlot =
		!!slot &&
		typeof slot === "object" &&
		slot.type === "title" &&
		slot.v === 1 &&
		typeof slot.title === "string" &&
		typeof slot.updatedAt === "string" &&
		typeof slot.pad === "string" &&
		(slot.source === undefined || slot.source === "auto" || slot.source === "user");
	const start = isSlot ? first + 1 : 0;
	const end = isSlot ? window.indexOf(10, start) : first;
	if (end < 0) return undefined;
	const entry = parse(window.subarray(start, end)) as Record<string, unknown> | undefined;
	if (!entry || typeof entry !== "object" || entry.type !== "session" || typeof entry.id !== "string") {
		return { id: undefined };
	}
	const id = entry.id;
	if (id === "" || id.length > 255 || id.includes("\0") || !id.isWellFormed()) return { id: undefined };
	return { id: id.replace(/[A-Z]/g, ch => ch.toLowerCase()) };
}

function fuzzBody(r: () => number, n: number): string {
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
	const ws = () => pick(["", "", "", "", " ", "\t", "\r", " \t "]);
	const pieces = [
		"a",
		"Z",
		"é",
		"日本",
		"😀",
		"\\u00e9",
		"\\ud83d\\ude00",
		"\\uD83D\\uDE00",
		"\\ud83d",
		"\\ude00",
		"\\uDBFF",
		"\\udc00\\ud800",
		"\\u0000",
		"\\n",
		'\\"',
		"\\\\",
		"\\\\ud800",
		"\\/",
		"\\t",
		"\x7f",
		"\u0080",
	];
	const badPieces = ["\t", "\x01", "\\x41", "\\u12", "\\a", "\\'"];
	const str = (): string => {
		let s = '"';
		for (let i = Math.floor(r() * 4); i > 0; i--) s += r() < 0.05 ? pick(badPieces) : pick(pieces);
		return `${s}"`;
	};
	const nums = [
		"0",
		"-0",
		"1",
		"-1",
		"1.5",
		"1e5",
		"1E+5",
		"-0.5e-3",
		"1e05",
		"123456789012345678901234567890",
		"1e400",
	];
	const badNums = [
		"01",
		"+1",
		"1.",
		"0x1F",
		"NaN",
		"Infinity",
		"-Infinity",
		".5",
		"1e",
		"00",
		"-",
		"1.e5",
		"-01",
		"1e+",
	];
	const value = (depth: number): string => {
		const k = r();
		if (depth > 2 || k < 0.3) return str();
		if (k < 0.45) return r() < 0.08 ? pick(badNums) : pick(nums);
		if (k < 0.55) return r() < 0.05 ? pick(["TRUE", "nul", "True", "undefined"]) : pick(["true", "false", "null"]);
		const items = Array.from({ length: Math.floor(r() * 3) }, () => value(depth + 1));
		if (k < 0.75) return `[${ws()}${items.join(`${ws()},${ws()}`)}${ws()}]`;
		return `{${items.map(item => `${str()}${ws()}:${ws()}${item}`).join(",")}}`;
	};
	const uuid = `01a1f6${(n % 256).toString(16).padStart(2, "0")}-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
	const idToken = (): string =>
		pick([
			`"${uuid}"`,
			`"${uuid}"`,
			`"${uuid.toUpperCase()}"`,
			'""',
			`"${"a".repeat(255)}"`,
			`"${"a".repeat(256)}"`,
			`"${"😀".repeat(127)}"`,
			`"${"😀".repeat(128)}"`,
			`"${"\\ud83d\\ude00".repeat(127)}"`,
			`"${"\\ud83d\\ude00".repeat(128)}"`,
			'"ab\\u0000cd"',
			'"ab\\ud800cd"',
			'"x\\uDC00"',
			"12",
			"null",
			'["a"]',
			`"${uuid}\\u00e9"`,
			'"ABC-É"',
			`"\\u0030${uuid.slice(1)}"`,
		]);
	const typeToken = () =>
		pick(['"session"', '"session"', '"session"', '"session"', '"Session"', '"sess\\u0069on"', '"title"', "1"]);
	const entries = [`"type"${ws()}:${ws()}${typeToken()}`, `"id"${ws()}:${ws()}${idToken()}`];
	for (let i = Math.floor(r() * 4); i > 0; i--) entries.push(`${str()}${ws()}:${ws()}${value(0)}`);
	if (r() < 0.08) entries.push(`"id":${idToken()}`);
	if (r() < 0.05) entries.push(`"type":${typeToken()}`);
	for (let i = entries.length - 1; i > 0; i--) {
		const j = Math.floor(r() * (i + 1));
		[entries[i], entries[j]] = [entries[j] as string, entries[i] as string];
	}
	let line = `${ws()}{${ws()}${entries.join(`${ws()},${ws()}`)}${ws()}}${ws()}`;
	if (r() < 0.03) {
		const depth = pick([999, 1000, 1001, 1500]);
		line = line.replace("{", `{"deep":${"[".repeat(depth)}${"]".repeat(depth)},`);
	}
	if (r() < 0.03) line = pick(["\f", "\v", "\u00a0", "\ufeff"]) + line;
	const k = r();
	let slot = "";
	if (k < 0.4) {
		slot = serializeTitleSlot({
			title: pick(["T", "cut \ud83d", "😀 x", "a\u0000b", "日本語".repeat(5)]),
			source: pick(["auto", "user", undefined] as const),
			updatedAt: "2026-12-05T00:00:02.000Z",
		});
	} else if (k < 0.5) {
		slot = pick([
			'{"type":"title","v":2,"title":"x","updatedAt":"u","pad":""}\n',
			'{"type":"title","v":1,"title":"x","updatedAt":"u"}\n',
			'{"type":"title","v":1,"title":"x","updatedAt":"u","pad":"","source":"bot"}\n',
			'{"type":"title","v":1,"title":"x","updatedAt":"u","pad":"","n":NaN}\n',
			'{"type":"title","v":1.0,"title":"x\\ud800","updatedAt":"u","pad":"","source":null}\n',
			'{"type":"title","v":1,"title":"x","updatedAt":"u","pad":"","source":"user"}\r\n',
			'{"type":"title","v":1e0,"title":"x","updatedAt":"u","pad":"   "}\n',
		]);
	}
	if (r() < 0.1) {
		// The header line's newline at byte 65,532 to 65,540 of the file.
		const target = 64 * 1024 + Math.floor(r() * 9) - 4;
		const wide = r() < 0.5;
		const at = line.indexOf("{") + 1;
		const need = target - Buffer.byteLength(`${slot}${line}\n`) - '"note":"",'.length;
		if (need > 0) {
			const fill = wide ? `${"é".repeat(Math.floor(need / 2))}${need % 2 ? "x" : ""}` : "x".repeat(need);
			line = `${line.slice(0, at)}"note":"${fill}",${line.slice(at)}`;
		}
	}
	return `${slot}${line}${r() < 0.92 ? "\n" : ""}${r() < 0.5 ? turn("t") : ""}`;
}

/** Bodies beside the random ones, at the edges of header parsing. */
const EDGES: string[] = [
	`{"deep":${"[".repeat(1001)}${"]".repeat(1001)},"type":"session","id":"${sid(1)}"}\n`,
	`{"deep":${"[".repeat(1000)}${"]".repeat(1000)},"type":"session","id":"${sid(2)}"}\n`,
	`{"type":"session","id":"${sid(3)}"}\r\n`,
	`\ufeff{"type":"session","id":"${sid(4)}"}\n`,
	`\f{"type":"session","id":"${sid(5)}"}\n`,
	`{"type":"session","id":"${sid(6)}","x":"\\\\ud800"}\n`,
	`{"type":"session","id":"a","id":"${sid(7)}"}\n`,
	`{"type":"session","id":"${sid(8)}","n":1e400}\n`,
	`{"type":"session","id":"${sid(9)}","s":"\\uD800\\uDC00"}\n`,
	`{"type":"session","id":"${sid(10)}","s":"\x7f"}\n`,
	`{"type":"session","id":"${sid(11)}","n":-0.0e-0}\n`,
	`{"type":"session","id":"${sid(12)}"} \n`,
	`{"type":"session","id":"${sid(13)}"}x\n`,
	`{"type":"session","id":"${sid(14)}",}\n`,
	`{"type":"session","id":"${sid(15)}","a":[1,]}\n`,
	`{"type":"session","id":"${sid(16)}","a":"\\u00"}\n`,
	`{"type":"title","v":1,"title":"\\ud800","updatedAt":"u","pad":"","source":"auto"}\n{"type":"session","id":"${sid(17)}"}\n`,
	`{"type":"title","v":1,"title":"t","updatedAt":"u","pad":"","source":"auto"}\n{"type":"title","v":1,"title":"t","updatedAt":"u","pad":""}\n`,
	`[{"type":"session","id":"${sid(18)}"}]\n`,
	`{"type":"session","id":"${sid(19)}","o":{"type":"x"}}\n`,
];

for (const way of ["fill", "append"] as const) {
	it.skipIf(!RD)(
		`FUZZ redis ${way}: storedSessionHeader, the Lua HEADER and JSON.parse give each body the same row`,
		async () => {
			// The module's storedSessionHeader, or storedSessionId on a build that exports only that.
			const helpers = storage_ as unknown as {
				storedSessionHeader?: (head: string) => { id: string | undefined } | undefined;
			};
			const rule = (body: string): string | undefined =>
				helpers.storedSessionHeader ? helpers.storedSessionHeader(body)?.id : storage_.storedSessionId(body);
			const r = random(way === "fill" ? 7 : 11);
			const count = way === "fill" ? FUZZ : Math.min(FUZZ, 2500);
			const bodies = [...EDGES, ...Array.from({ length: count }, (_unused, n) => fuzzBody(r, n))];
			const admin = new RedisClient(RD as string);
			const prefix = `rv-m2r3-fuzz-${way}:${crypto.randomUUID()}:`;
			const tally = {
				bodies: bodies.length,
				withRow: 0,
				tsVsRef: 0,
				luaVsTs: 0,
				luaVsTsNestedPast1000: 0,
				skipped: 0,
			};
			// cjson refuses nesting past 1,000 levels (its decode_max_depth); JSON.parse takes it.
			const nestedPast1000 = (body: string): boolean => /\[{1000}/.test(body);
			const examples: string[] = [];
			const show = (body: string) =>
				JSON.stringify(body.length > 160 ? `${body.slice(0, 120)}…(${body.length})` : body);
			try {
				const pathOf = (index: number) => `${DIR}/fuzz-${index}.jsonl`;
				if (way === "fill") {
					for (const [index, body] of bodies.entries()) {
						await admin.set(`${prefix}file:${pathOf(index)}`, body);
						await admin.hset(`${prefix}meta`, pathOf(index), "1796462400000");
					}
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix, scanCount: 200 });
				} else {
					await RedisSessionStorage.enablePathIndex({ client: admin, prefix });
					const s = await RedisSessionStorage.create({ client: admin, prefix });
					// Writer creation is synchronous, so load its target directory first.
					await s.load({ dirs: [DIR] });
					for (const [index, body] of bodies.entries()) {
						// Cut before the header line's newline, so the second append completes it (the script's own reading).
						const firstNl = body.indexOf("\n");
						const secondNl = firstNl < 0 ? -1 : body.indexOf("\n", firstNl + 1);
						const headerEnd =
							firstNl < 0
								? body.length
								: parseTitleSlotLine(body.slice(0, firstNl))
									? secondNl < 0
										? body.length
										: secondNl
									: firstNl;
						let cut = Math.min(headerEnd, Math.max(1, Math.floor(r() * (headerEnd + 1))));
						// Never between the two halves of a surrogate pair: that would store U+FFFD twice, other bytes.
						if (cut < body.length && /[\uDC00-\uDFFF]/.test(body[cut] ?? "")) cut--;
						const first = body.slice(0, cut);
						if (Buffer.byteLength(first) > 64 * 1024 || cut >= body.length) {
							tally.skipped++;
							continue;
						}
						const w = s.openWriter(pathOf(index));
						await w.append(first);
						await w.append(body.slice(cut));
						await w.close();
					}
					await s.drain();
				}
				const hash = (await admin.hgetall(`${prefix}ids`)) as Record<string, string>;
				for (const [index, body] of bodies.entries()) {
					const ts = rule(body);
					const ref = reference(body)?.id;
					if (ts !== undefined) tally.withRow++;
					if (ts !== ref) {
						tally.tsVsRef++;
						if (examples.length < 12) examples.push(`ts=${ts} ref=${ref} ${show(body)}`);
					}
					if (!(await admin.exists(`${prefix}file:${pathOf(index)}`))) continue;
					const lua = hash[pathOf(index)];
					if (lua !== ts && nestedPast1000(body)) tally.luaVsTsNestedPast1000++;
					else if (lua !== ts) {
						tally.luaVsTs++;
						if (examples.length < 24) examples.push(`lua=${lua} ts=${ts} ${show(body)}`);
					}
				}
			} finally {
				const keys = (await admin.send("KEYS", [`${prefix}*`])) as string[];
				for (let i = 0; i < keys.length; i += 500) await admin.send("DEL", keys.slice(i, i + 500));
				admin.close();
			}
			console.log(`FUZZ ${way} ${JSON.stringify({ ...tally, examples })}`);
			expect({ tsVsRef: tally.tsVsRef, luaVsTs: tally.luaVsTs }).toEqual({ tsVsRef: 0, luaVsTs: 0 });
		},
		600_000,
	);
}

// ---- 9. PostgreSQL without the C index: a file the directory delete itself removes, created after its lock ------
for (const cIndex of [true, false]) {
	it.skipIf(!PG)(
		`EXTRA postgres ${cIndex ? "with" : "without"} the C index: a file committed under the directory between the delete's lock and its session delete leaves no id row`,
		async () => {
			await using db = await openLeaseDb("postgres", PG as string);
			const ids = `${db.table}_ids`;
			await (await db.open({ claims: false })).drain();
			if (!cIndex) await db.sql(`DROP INDEX IF EXISTS ${`${ids}_cpath`.slice(0, 63)}`);
			const del = await tapped(db, "del");
			const w = await db.open({ claims: false });
			const P = sessionPath(1);
			const stem = P.slice(0, -".jsonl".length);
			const X = `${stem}/Late.jsonl`;
			await del.s.writeText(P, header(sid(1)) + turn("p"));
			await del.s.writeText(`${stem}/One.jsonl`, header(sid(2)) + turn("one"));
			await del.s.drain();
			let wrote = "not run";
			// After the delete's lock statement, before its delete of the session rows under the directory.
			del.t.before(
				q => new RegExp(`^WITH gone AS \\(DELETE FROM \\S*${db.table}\\b`).test(q),
				async () => {
					wrote = await w.writeText(X, header(sid(4)) + turn("late")).then(
						() => "ok",
						e => String(e).slice(0, 120),
					);
				},
			);
			await del.s.deleteSessionWithArtifacts(P);
			await del.s.drain();
			const differ = await outOfStep(db);
			console.log(
				`EXTRA cIndex=${cIndex} ${JSON.stringify({ wrote, paths: (await db.paths()).map(p => p.slice(-30)), rows: (await idRows(db)).map(([p, i]) => [p.slice(-30), i.slice(-3)]), parts: (await db.sql(`SELECT count(*) AS n FROM ${db.table}_parts WHERE path = @1`, [X]))[0]?.n, differ })}`,
			);
			expect(differ).toEqual([]);
		},
		60_000,
	);
}
