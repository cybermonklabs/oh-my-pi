import { expect, it } from "bun:test";
import { type ReservedSQL, SQL } from "bun";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageResult,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { type MySqlTestIsolation, mysqlIsolationReads } from "../helpers/sql-session-storage";
import {
	blobLockWaiting,
	DB_NOW,
	gatedClient,
	type GatedClient,
	LEASE_BACKENDS,
	type LeaseDb,
	openLeaseDb,
	reserveWrapped,
	transcript,
} from "./sql-session-lease-fixture";
import type { SentStatement } from "./sql-statement-recorder";

const ID = "01a1f600-0000-7000-8000-00000000000a";
const FILE = `/sessions/p/2026-12-05T00-00-00-001Z_${ID}.jsonl`;
const STEM = FILE.slice(0, -6);
const UNDER = [`${STEM}/One.jsonl`, `${STEM}/deep/Two.jsonl`, `${STEM}/\tlow.jsonl`];
const BESIDE = [`${STEM} b.jsonl`, `${STEM}0.jsonl`, `${STEM}-x/Keep.jsonl`];

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Index Cond"?: string;
	Plans?: PlanNode[];
}
function scans(node: PlanNode): PlanNode[] {
	return [
		...(node["Node Type"] === "Seq Scan" || (/Index (Only )?Scan$/.test(node["Node Type"]) && !node["Index Cond"])
			? [node]
			: []),
		...(node.Plans ?? []).flatMap(scans),
	];
}

/** `client`, which also records each statement `match` finds, with its values, into `into`. */
function recording(client: SqlSessionStorageClient, match: RegExp, into: SentStatement[]): SqlSessionStorageClient {
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		unsafe(query, values) {
			if (match.test(query)) into.push({ sql: query, values: [...(values ?? [])] });
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(exec(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
}

/** A directory delete's lock of the session rows under its directory, with or without listed paths beside the range. */
const LOCK_UNDER = /^SELECT path(?:, mtime_ms)? FROM .* WHERE .*substr\(path, .* ORDER BY path FOR UPDATE$/;

/** A client from {@link heldBeforeCommit} and the gate that holds one of its transactions open before its COMMIT. */
interface HeldClient {
	readonly client: SqlSessionStorageClient;
	/** Hold the next transaction that runs a statement the pattern finds, after its last statement. */
	close(): void;
	/** Resolves once a transaction waits at the closed gate. */
	paused(): Promise<void>;
	/** Let the waiting transaction commit. */
	open(): void;
	/** With `identify`, the MySQL CONNECTION_ID() of the transaction the gate last held. */
	heldConnection(): number | undefined;
}

/** A locking statement a held transaction sent, with the plan MySQL's EXPLAIN gave it on that connection just before. */
interface ExplainedStatement extends SentStatement {
	plan: Array<Record<string, unknown>>;
}

/** A statement that takes row locks: a locking read, a DELETE or an UPDATE. */
const LOCKING = /^(DELETE|UPDATE) | FOR UPDATE$/;

/**
 * `client`, which records every statement of its transactions into `into` and, once closed, holds the next
 * transaction that runs a statement `match` finds after its last statement, before its COMMIT, until the test opens
 * the gate: that transaction then holds every lock it takes, so a write on another connection meets them all. With
 * `explained`, while the gate is closed each locking statement is first EXPLAINed on its own connection, in its
 * transaction, so the plan is the one the statement then runs with (on MySQL InnoDB's estimates change with every row
 * the transaction deletes). A transaction is one of the client's `transaction()`, or one the store opens on a
 * connection `reserve()` gave it (`START TRANSACTION` ... `COMMIT`): on MySQL and MariaDB every journal write runs so,
 * a session delete and a rename among them (r6 section 4).
 */
function heldBeforeCommit(
	client: SqlSessionStorageClient,
	match: RegExp,
	into: SentStatement[],
	explained?: ExplainedStatement[],
	identify = false,
): HeldClient {
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	let heldConnection: number | undefined;
	// One statement of a transaction on `executor`: recorded, matched, and EXPLAINed first while the gate is closed.
	const statement = async (
		executor: SqlSessionStorageTransaction,
		query: string,
		values: unknown[] | undefined,
	): Promise<boolean> => {
		into.push({ sql: query, values: [...(values ?? [])] });
		if (gate && explained && LOCKING.test(query)) {
			const plan = (await executor.unsafe(`EXPLAIN ${query}`, values)) as ExplainedStatement["plan"];
			explained.push({ sql: query, values: [...(values ?? [])], plan });
		}
		return match.test(query);
	};
	// After the last statement of a transaction on `executor` that ran a matching one, while the gate is closed.
	const hold = async (executor: SqlSessionStorageTransaction): Promise<void> => {
		const holding = gate;
		if (!holding) return;
		if (identify) {
			// A read of no table, after the transaction's last statement: it takes no lock and no snapshot.
			const [row] = (await executor.unsafe("SELECT CONNECTION_ID() AS id")) as Array<Record<string, unknown>>;
			heldConnection = Number(row?.id);
		}
		reached.resolve();
		await holding.promise;
	};
	const reserve = client.reserve?.bind(client);
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback =>
				client.transaction(async transaction => {
					let matched = false;
					await callback({
						async unsafe(query, values) {
							matched = (await statement(transaction, query, values)) || matched;
							return transaction.unsafe(query, values);
						},
					});
					if (matched) await hold(transaction);
				}),
			end: () => client.end?.() ?? Promise.resolve(),
			...(reserve && {
				async reserve() {
					const connection = await reserve();
					// The store's own transaction on this connection, from its START TRANSACTION to its end.
					let open = false;
					let matched = false;
					return {
						async unsafe(query, values) {
							if (query === "START TRANSACTION") {
								open = true;
								matched = false;
							} else if (open && (query === "COMMIT" || query === "ROLLBACK")) {
								open = false;
								if (query === "COMMIT" && matched) await hold(connection);
							} else if (open) matched = (await statement(connection, query, values)) || matched;
							return connection.unsafe(query, values);
						},
						release: () => connection.release(),
						close: () => connection.close(),
					};
				},
			}),
		},
		close() {
			gate = Promise.withResolvers<void>();
			reached = Promise.withResolvers<void>();
		},
		paused: () => reached.promise,
		open() {
			gate?.resolve();
			gate = undefined;
		},
		heldConnection: () => heldConnection,
	};
}

/**
 * The statements of `explained` whose plan reads a table other than by a range or a lookup of its primary key: by a
 * scan of the table (ALL) or of a whole key (index), or by another key. Each with its plan, as table:type:key.
 */
function unboundedPlans(explained: readonly ExplainedStatement[]): string[] {
	return explained
		.filter(({ plan }) =>
			plan.some(row => row.table !== null && (row.key !== "PRIMARY" || ["ALL", "index"].includes(String(row.type)))),
		)
		.map(
			({ sql, plan }) =>
				`${sql.slice(0, 90)} :: ${plan.map(row => `${row.table}:${row.type}:${row.key}`).join(" ")}`,
		);
}

/** `writer`'s attempt at `update`: "committed", or the error it failed with (a lock wait past its timeout). */
function attempt(writer: SQL, update: string, values: unknown[]): Promise<string> {
	return writer.unsafe(update, values).then(() => "committed", String);
}

for (const { adapter, url } of LEASE_BACKENDS) {
	for (const indexed of adapter === "postgres" ? [true, false] : [true]) {
		it.skipIf(!url)(
			`a directory delete removes only its locked rows and references, and staged parts ${indexed ? "with" : "without"} the parts C index, on ${adapter}`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const sent: SentStatement[] = [];
				let active = false;
				const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
					const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
						async unsafe(query, values) {
							if (active && adapter === "postgres") {
								// A small fixture must not hide a usable range behind the planner's preference for a heap scan.
								if (/^(SELECT |DELETE |WITH )/.test(query))
									await executor.unsafe("SET LOCAL enable_seqscan = off");
							}
							if (adapter === "postgres" && query === "COMMIT")
								await executor.unsafe("SELECT pg_catalog.pg_stat_force_next_flush()");
							if (active) sent.push({ sql: query, values: [...(values ?? [])] });
							return executor.unsafe(query, values);
						},
					});
					return {
						options: client.options,
						unsafe: (q, v) => exec(client).unsafe(q, v),
						transaction: cb => client.transaction(tx => cb(exec(tx))),
						end: () => client.end?.() ?? Promise.resolve(),
						...reserveWrapped(client, exec),
					};
				};
				const store = await db.open({ claims: false, wrap });
				if (adapter === "postgres" && !indexed) await db.sql(`DROP INDEX ${db.table}_ppath`);
				const image = Buffer.alloc(2048, 9);
				const hash = new Bun.SHA256().update(image).digest("hex");
				store.blobTier.store(hash, image, "image/png");
				await store.drain();
				for (const file of [FILE, ...UNDER, ...BESIDE])
					await store.writeText(file, transcript(ID, `blob:sha256:${hash}`));
				await store.drain();
				const staged = `${STEM}/Unpublished.jsonl#staging-1796462400000-dead`;
				await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, 0, 'staged')`, [
					staged,
				]);
				const scanCounts = async (): Promise<Map<string, number>> => {
					await db.sql("SELECT pg_catalog.pg_stat_clear_snapshot()");
					const rows = await db.sql(
						"SELECT relname, seq_scan FROM pg_stat_user_tables WHERE relname IN (@1, @2, @3)",
						[db.table, `${db.table}_parts`, `${db.table}_refs`],
					);
					return new Map(rows.map(row => [String(row.relname), Number(row.seq_scan)]));
				};
				const beforeScans = adapter === "postgres" ? await scanCounts() : undefined;
				active = true;
				await store.deleteSessionWithArtifacts(FILE);
				await store.drain();
				active = false;
				const afterScans = adapter === "postgres" ? await scanCounts() : undefined;
				const scanDeltas =
					afterScans && beforeScans
						? Object.fromEntries(
								[...afterScans].map(([table, count]) => [table, count - (beforeScans.get(table) ?? 0)]),
							)
						: undefined;
				if (scanDeltas) {
					expect(scanDeltas[db.table]).toBe(0);
					expect(scanDeltas[`${db.table}_refs`]).toBe(0);
					if (indexed) expect(scanDeltas[`${db.table}_parts`]).toBe(0);
				}
				expect((await db.paths()).sort()).toEqual([...BESIDE].sort());
				for (const suffix of ["_parts", "_refs", "_ids"]) {
					const paths = (await db.sql(`SELECT DISTINCT path FROM ${db.table}${suffix}`))
						.map(row => String(row.path))
						.sort();
					expect(paths).toEqual([...BESIDE].sort());
				}
				const refs = sent.filter(({ sql }) => sql.startsWith("SELECT sha256, path FROM "));
				expect(refs.length).toBeGreaterThan(0);
				for (const read of refs) {
					expect(read.sql).toContain(" WHERE path IN (");
					expect(
						read.values.every(
							value => [FILE, ...UNDER].includes(String(value)) || String(value).startsWith("blob:sha256:"),
						),
					).toBe(true);
				}
				const rangeReads = sent.filter(
					({ sql }) => /^SELECT path(?:, mtime_ms, byte_len)? FROM /.test(sql) && sql.includes("substr("),
				);
				expect(rangeReads.length).toBeGreaterThan(0);
				if (adapter === "postgres") {
					for (const read of rangeReads) {
						expect(read.sql).toContain('path COLLATE "C" >= ');
						if (read.sql.startsWith("SELECT path, mtime_ms, byte_len ")) expect(read.values[0]).toBe(`${STEM}/`);
					}
					const queries = sent.filter(({ sql }) =>
						/^(SELECT path |SELECT path, |SELECT sha256, path |DELETE FROM |WITH gone )/.test(sql),
					);
					const plans: Array<{ sql: string; scans: string[] }> = [];
					const planner = new SQL({ url: db.dsn, max: 1 });
					try {
						for (const query of queries) {
							const [row] = await planner.transaction(async transaction => {
								await transaction.unsafe("SET LOCAL enable_seqscan = off");
								return (await transaction.unsafe(`EXPLAIN (FORMAT JSON) ${query.sql}`, query.values)) as Array<{
									"QUERY PLAN": unknown;
								}>;
							});
							const value = row?.["QUERY PLAN"];
							const [plan] = (typeof value === "string" ? JSON.parse(value) : value) as Array<{
								Plan: PlanNode;
							}>;
							const found = scans(plan.Plan);
							plans.push({
								sql: query.sql,
								scans: found.map(node => `${node["Node Type"]}:${node["Relation Name"] ?? node["Index Name"]}`),
							});
							expect(
								found.filter(node => indexed || node["Relation Name"] !== `${db.table}_parts`),
								JSON.stringify({ adapter, sql: query.sql, values: query.values, plan: plan.Plan }),
							).toEqual([]);
						}
					} finally {
						await planner.end();
					}
					if (!indexed)
						expect(plans.some(plan => plan.scans.some(scan => scan.includes(`${db.table}_parts`)))).toBe(true);
					console.log("DIRECTORY_PLANS", JSON.stringify({ indexed, plans, scanDeltas }));
				} else {
					for (const query of rangeReads) {
						const plan = await db.sql(
							`${adapter === "sqlite" ? "EXPLAIN QUERY PLAN" : "EXPLAIN"} ${query.sql}`,
							query.values,
						);
						const diagnostic = JSON.stringify({ adapter, sql: query.sql, values: query.values, plan });
						if (adapter === "sqlite")
							expect(
								plan.some(
									row =>
										String(row.detail).includes("SEARCH") && String(row.detail).includes("path>? AND path<?"),
								),
								diagnostic,
							).toBe(true);
						else
							expect(
								plan.some(row => row.key === "PRIMARY" && ["range", "index_merge"].includes(String(row.type))),
								diagnostic,
							).toBe(true);
						console.log("DIRECTORY_RANGE", adapter, JSON.stringify(plan));
					}
				}
			},
			60_000,
		);
	}
}

// A directory delete's lock takes the directory's key range, and no row outside it, also after a large delete under
// the directory. Until InnoDB's purge removes deleted rows, MySQL's estimate of a key range still counts them, while
// the table's statistics leave them out, so a scan of the whole primary key looks cheaper than the range: planned so,
// the lock takes every row of the table, and a write to any other session waits for the delete to commit. The row
// guards MySQL, and MariaDB is the control: MariaDB 11.8 plans the lock as a key range without the hint too. Here a
// snapshot, open on another connection from before the large delete to the end, keeps purge from removing the deleted
// rows, and ANALYZE TABLE brings the statistics up to date at once, as InnoDB's own recalculation does in the
// background after so many changed rows.
it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
	"a directory delete after a large delete under its directory locks no row outside the directory, on mysql",
	async () => {
		await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
		const lockRead = /^SELECT path(?:, mtime_ms)? FROM .* OR \(.*\) ORDER BY path FOR UPDATE$/;
		const locks: SentStatement[] = [];
		let gate: GatedClient | undefined;
		const deleter = await db.open({
			claims: false,
			wrap: client => {
				gate = gatedClient(recording(client, lockRead, locks), lockRead);
				return gate.client;
			},
		});
		if (!gate) throw new Error("the deleting store's client was not gated");
		// Another session, whose row sorts before the directory's range.
		const otherId = "01a1f600-0000-7000-8000-00000000000b";
		const other = `/sessions/o/2026-12-05T00-00-00-000Z_${otherId}.jsonl`;
		await deleter.writeText(other, transcript(otherId, "kept"));
		for (const file of [FILE, ...UNDER]) await deleter.writeText(file, transcript(ID, "kept"));
		await deleter.drain();
		const gone = Array.from({ length: 400 }, (_, index) => `${STEM}/gone/${String(index).padStart(3, "0")}.jsonl`);
		const rows = gone.map((_, index) => `(@${index + 1}, '', 0, 0)`).join(", ");
		await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES ${rows}`, gone);
		const reader = new SQL({ url: db.dsn, max: 1 });
		const writer = new SQL({ url: db.dsn, max: 1 });
		const snapshot = await reader.reserve();
		try {
			await snapshot.unsafe("START TRANSACTION WITH CONSISTENT SNAPSHOT");
			await db.sql(`DELETE FROM ${db.table} WHERE path >= @1 AND path < @2`, [`${STEM}/gone/`, `${STEM}/gone0`]);
			await db.sql(`ANALYZE TABLE ${db.table}`);
			// A write that waits for a lock fails after 2 s; one that takes no lock of the delete's commits at once.
			await writer.unsafe("SET SESSION innodb_lock_wait_timeout = 2");
			gate.close();
			const deleting = deleter.deleteSessionWithArtifacts(FILE);
			let reached = "";
			let write = "";
			let plans: Record<string, unknown> = {};
			try {
				reached = await Promise.race([gate.paused().then(() => "locked"), deleting.then(() => "finished")]);
				const [lock] = locks;
				if (reached === "locked" && lock) {
					// The plan of the lock as the store sent it, and as before its hint (no FORCE INDEX, the key alone
					// read): logged, not asserted.
					plans = {
						sent: await db.sql(`EXPLAIN ${lock.sql}`, lock.values),
						unhinted: await db.sql(
							`EXPLAIN ${lock.sql.replace(", mtime_ms", "").replace(" FORCE INDEX (PRIMARY)", "")}`,
							lock.values,
						),
					};
					const update = `UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = ?`;
					write = await writer.unsafe(update, [other]).then(() => "committed", String);
				}
			} finally {
				gate.open();
			}
			await deleting;
			console.log("LARGE_DELETE_LOCK", JSON.stringify({ reached, write, plans }));
			expect({ reached, write }).toEqual({ reached: "locked", write: "committed" });
			expect(await db.paths()).toEqual([other]);
		} finally {
			await snapshot.unsafe("COMMIT").catch(() => undefined);
			snapshot.release();
			await reader.end();
			await writer.end();
		}
	},
	60_000,
);

// A directory delete deletes parts by three ranges of the parts' key: those under the directory that no session row
// owns (a killed first write's staging), the session's own staging parts (a killed full write's), and the session's
// own parts. Each DELETE was planned as a scan of every part, which locked every part of every session until it
// committed: on MySQL 8.4 once purge had a backlog of deleted parts in the range (InnoDB's estimate of a range counts
// them, the table's statistics do not), and on MariaDB 11.8 when the range held most of the parts. Each locking
// statement of the delete is EXPLAINed on its connection just before it runs, and must read every table by a range or
// a lookup of its primary key; a part outside the range must take a write while the delete is held open after its
// last statement, before its COMMIT, so the write meets every lock it takes, and again after it as the control. The
// session table holds the session's row alone, on which the lock of the session rows was planned as a scan of the
// whole key on MySQL. Purge is held back and the statistics updated as in the row above.
const PART_RANGES = [
	{
		what: "parts under its directory",
		// Each range's part the delete takes (`live`), its 400 more parts (`bulk`), and the bulk alone as a WHERE.
		live: [`${STEM}/Unpublished.jsonl#staging-1796462400000-dead`, 0],
		bulk: (index: number) => [`${STEM}/gone/${String(index).padStart(3, "0")}.jsonl#staging-1796462400000-dead`, 0],
		clear: ["path >= @1 AND path < @2", [`${STEM}/gone/`, `${STEM}/gone0`]],
		// A value the range's DELETE binds: the directory.
		bound: `${STEM}/`,
	},
	{
		what: "the session's staging parts",
		live: [`${FILE}#staging-1796462400000-live`, 0],
		bulk: (index: number) => [`${FILE}#staging-1796462400000-g${String(index).padStart(3, "0")}`, 0],
		clear: ["path >= @1 AND path < @2", [`${FILE}#staging-1796462400000-g`, `${FILE}#staging-1796462400000-h`]],
		// A value the range's DELETE binds: the session's staging prefix.
		bound: `${FILE}#staging-`,
	},
	{
		what: "the session's own parts",
		live: [FILE, 999_999],
		bulk: (index: number) => [FILE, 1_000_000 + index],
		clear: ["path = @1 AND start_offset >= @2", [FILE, 1_000_000]],
		// The value the DELETE of a path's parts binds: the path.
		bound: FILE,
	},
] as const;
for (const { what, live, bulk, clear, bound } of PART_RANGES) {
	for (const backlog of [true, false]) {
		it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
			backlog
				? `a directory delete after a large delete of ${what} locks no part outside their range, on mysql`
				: `a directory delete of ${what}, most of the parts, locks no part outside their range, on mysql`,
			async () => {
				await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
				const sent: SentStatement[] = [];
				const explained: ExplainedStatement[] = [];
				let held: HeldClient | undefined;
				const deleter = await db.open({
					claims: false,
					wrap: client => {
						held = heldBeforeCommit(client, LOCK_UNDER, sent, explained);
						return held.client;
					},
				});
				const gate = held;
				if (!gate) throw new Error("the deleting store's client was not held");
				await deleter.writeText(FILE, transcript(ID, "kept"));
				await deleter.drain();
				const parts = `${db.table}_parts`;
				// A part on either side of the range, and in it a part the delete takes.
				const outside = ["/outside/left.jsonl", "/z/outside/right.jsonl"];
				await db.sql(
					`INSERT INTO ${parts} (path, start_offset, content) VALUES (@1, 0, 'kept'), (@2, @3, 'taken'), (@4, 0, 'kept')`,
					[outside[0], ...live, outside[1]],
				);
				// 400 more parts in the range: most of the parts table.
				const keys = Array.from({ length: 400 }, (_, index) => bulk(index));
				const rows = keys.map((_, index) => `(@${2 * index + 1}, @${2 * index + 2}, '')`).join(", ");
				await db.sql(`INSERT INTO ${parts} (path, start_offset, content) VALUES ${rows}`, keys.flat());
				const reader = new SQL({ url: db.dsn, max: 1 });
				const writer = new SQL({ url: db.dsn, max: 1 });
				const snapshot = await reader.reserve();
				try {
					// With `backlog`, they are deleted while a snapshot keeps purge from removing them.
					await snapshot.unsafe("START TRANSACTION WITH CONSISTENT SNAPSHOT");
					if (backlog) await db.sql(`DELETE FROM ${parts} WHERE ${clear[0]}`, [...clear[1]]);
					await db.sql(`ANALYZE TABLE ${parts}`);
					await writer.unsafe("SET SESSION innodb_lock_wait_timeout = 2");
					const update = `UPDATE ${parts} SET content = 'changed' WHERE path = ? AND start_offset = 0`;
					gate.close();
					const deleting = deleter.deleteSessionWithArtifacts(FILE);
					let reached = "";
					let write = "";
					try {
						reached = await Promise.race([gate.paused().then(() => "held"), deleting.then(() => "finished")]);
						if (reached === "held") write = await attempt(writer, update, [outside[0]]);
					} finally {
						gate.open();
					}
					await deleting;
					// The control: the same write goes through once the delete has committed.
					const after = await attempt(writer, update, [outside[0]]);
					const plans = explained.map(({ sql, plan }) => [
						sql.slice(0, 70),
						plan.map(row => `${row.table}:${row.type}:${row.key}:${row.rows}`).join(" "),
					]);
					console.log("PART_RANGE_LOCK", JSON.stringify({ what, backlog, reached, write, after, plans }));
					// The DELETE of the range, as the store sent it.
					const rangeDelete = explained.find(
						({ sql, values }) => sql.startsWith("DELETE ") && sql.includes("_parts ") && values.includes(bound),
					);
					expect({
						reached,
						sent: rangeDelete !== undefined,
						unbounded: unboundedPlans(explained),
						write,
						after,
					}).toEqual({
						reached: "held",
						sent: true,
						unbounded: [],
						write: "committed",
						after: "committed",
					});
					expect((await db.sql(`SELECT path FROM ${parts} ORDER BY path`)).map(row => String(row.path))).toEqual(
						outside,
					);
				} finally {
					await snapshot.unsafe("COMMIT").catch(() => undefined);
					snapshot.release();
					await reader.end();
					await writer.end();
				}
			},
			60_000,
		);
	}
}

// A rename moves its session's parts to the new path by one UPDATE of the parts' key, as a staged write's swap moves
// its staging parts. On MySQL 8.4 the UPDATE was planned as a scan of the whole key when the session held most of the
// parts, or after a large delete of them that purge had not yet removed, and so locked every part of every session
// until it committed. As for a directory delete above, each locking statement on the parts is EXPLAINed just before it
// runs, and a part outside both paths must take a write while the rename is held open before its COMMIT, and after.
const MOVED = `/sessions/q/2026-12-05T00-00-00-001Z_${ID}.jsonl`;
for (const backlog of [true, false]) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		backlog
			? "a rename after a large delete of its session's parts locks no part outside its paths, on mysql"
			: "a rename of a session that holds most of the parts locks no part outside its paths, on mysql",
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
			const sent: SentStatement[] = [];
			const explained: ExplainedStatement[] = [];
			let held: HeldClient | undefined;
			const mover = await db.open({
				claims: false,
				wrap: client => {
					held = heldBeforeCommit(client, /^UPDATE \S+_parts\b.* SET path = /, sent, explained);
					return held.client;
				},
			});
			const gate = held;
			if (!gate) throw new Error("the renaming store's client was not held");
			await mover.writeText(FILE, transcript(ID, "kept"));
			await mover.drain();
			const parts = `${db.table}_parts`;
			// A part on either side of both paths, and a part of the session the rename moves.
			const outside = ["/outside/left.jsonl", "/z/outside/right.jsonl"];
			await db.sql(
				`INSERT INTO ${parts} (path, start_offset, content) VALUES (@1, 0, 'kept'), (@2, 999999, ''), (@3, 0, 'kept')`,
				[outside[0], FILE, outside[1]],
			);
			// 400 more parts of the session: most of the parts table.
			const keys = Array.from({ length: 400 }, (_, index) => [FILE, 1_000_000 + index]);
			const rows = keys.map((_, index) => `(@${2 * index + 1}, @${2 * index + 2}, '')`).join(", ");
			await db.sql(`INSERT INTO ${parts} (path, start_offset, content) VALUES ${rows}`, keys.flat());
			const reader = new SQL({ url: db.dsn, max: 1 });
			const writer = new SQL({ url: db.dsn, max: 1 });
			const snapshot = await reader.reserve();
			try {
				// With `backlog`, they are deleted while a snapshot keeps purge from removing them.
				await snapshot.unsafe("START TRANSACTION WITH CONSISTENT SNAPSHOT");
				if (backlog) await db.sql(`DELETE FROM ${parts} WHERE path = @1 AND start_offset >= @2`, [FILE, 1_000_000]);
				await db.sql(`ANALYZE TABLE ${parts}`);
				await writer.unsafe("SET SESSION innodb_lock_wait_timeout = 2");
				const update = `UPDATE ${parts} SET content = 'changed' WHERE path = ? AND start_offset = 0`;
				gate.close();
				const moving = mover.rename(FILE, MOVED);
				let reached = "";
				let write = "";
				try {
					reached = await Promise.race([gate.paused().then(() => "held"), moving.then(() => "finished")]);
					if (reached === "held") write = await attempt(writer, update, [outside[0]]);
				} finally {
					gate.open();
				}
				await moving;
				// The control: the same write goes through once the rename has committed.
				const after = await attempt(writer, update, [outside[0]]);
				const onParts = explained.filter(({ sql }) => sql.includes("_parts "));
				const plans = onParts.map(({ sql, plan }) => [
					sql.slice(0, 70),
					plan.map(row => `${row.table}:${row.type}:${row.key}:${row.rows}`).join(" "),
				]);
				console.log("RENAME_PARTS_LOCK", JSON.stringify({ backlog, reached, write, after, plans }));
				expect({
					reached,
					sent: onParts.some(({ sql }) => sql.startsWith("UPDATE ")),
					unbounded: unboundedPlans(onParts),
					write,
					after,
				}).toEqual({ reached: "held", sent: true, unbounded: [], write: "committed", after: "committed" });
				const paths = await db.sql(`SELECT DISTINCT path FROM ${parts} ORDER BY path`);
				expect(paths.map(row => String(row.path))).toEqual([outside[0], MOVED, outside[1]]);
			} finally {
				await snapshot.unsafe("COMMIT").catch(() => undefined);
				snapshot.release();
				await reader.end();
				await writer.end();
			}
		},
		60_000,
	);
}

// A session delete names the session's own path and every path the store has indexed under its directory. On MySQL
// two statements of the delete of a dense directory read the whole session table, and so locked every row of it: the
// lock, with thousands of listed keys beside the directory's range (it now names only the paths outside the
// directory), and the DELETE of the last session rows under the directory, as each row the delete removes lowers
// InnoDB's estimate of the table's rows at once (it now forces the primary key, as it does on MariaDB, which planned a
// DELETE of 100 rows of one table of 400 as a scan). Each locking statement of the delete is EXPLAINed on its
// connection just before it runs, and must read every table by a range or a lookup of its primary key. The rows guard
// MySQL, and MariaDB is the control: MariaDB 11.8 planned every statement of the delete before these changes, which
// joined the parts to the rows, as a key range. The delete is held open after its last statement, before its COMMIT.
for (const share of [95, 99]) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a directory delete of a directory that holds ${share}% of the session rows locks no row outside the directory, on mysql`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
			const sent: SentStatement[] = [];
			const explained: ExplainedStatement[] = [];
			let held: HeldClient | undefined;
			const deleter = await db.open({
				claims: false,
				wrap: client => {
					held = heldBeforeCommit(client, LOCK_UNDER, sent, explained);
					return held.client;
				},
			});
			const gate = held;
			if (!gate) throw new Error("the deleting store's client was not held");
			await deleter.writeText(FILE, transcript(ID, "victim"));
			await deleter.drain();
			// 4,000 session rows, `share`% of them under the directory and the rest outside it, sorting before it.
			const total = 4000;
			const inside = (total * share) / 100;
			const paths = Array.from(
				{ length: total },
				(_, index) => `${index < inside ? `${STEM}/` : "/outer/"}${String(index).padStart(6, "0")}.jsonl`,
			);
			for (let start = 0; start < total; start += 400) {
				const batch = paths.slice(start, start + 400);
				const rows = batch.map((_, index) => `(@${index + 1}, '', 0, 0)`).join(", ");
				await db.sql(`INSERT INTO ${db.table} (path, content, mtime_ms, byte_len) VALUES ${rows}`, batch);
			}
			await db.sql(`ANALYZE TABLE ${db.table}`);
			const outside = paths.slice(inside);
			const writer = new SQL({ url: db.dsn, max: 1 });
			try {
				await writer.unsafe("SET SESSION innodb_lock_wait_timeout = 2");
				const update = `UPDATE ${db.table} SET mtime_ms = mtime_ms + 1 WHERE path = ?`;
				gate.close();
				// The delete indexes the directory's rows first, so it names all of them.
				const deleting = deleter.deleteSessionWithArtifacts(FILE);
				let reached = "";
				let write = "";
				try {
					reached = await Promise.race([gate.paused().then(() => "held"), deleting.then(() => "finished")]);
					if (reached === "held") write = await attempt(writer, update, [outside[0]]);
				} finally {
					gate.open();
				}
				await deleting;
				// The control: the same write goes through once the delete has committed.
				const after = await attempt(writer, update, [outside[0]]);
				const lock = sent.find(({ sql }) => LOCK_UNDER.test(sql));
				const listed = lock?.values.filter(value => String(value).endsWith(".jsonl")).length;
				// Each statement shape with its plans, and how many times it ran with each.
				const plans: Record<string, number> = {};
				for (const { sql, plan } of explained) {
					const key = `${sql.slice(0, 60)} :: ${plan.map(row => `${row.table}:${row.type}:${row.key}`).join(" ")}`;
					plans[key] = (plans[key] ?? 0) + 1;
				}
				console.log("DENSE_DIRECTORY_LOCK", JSON.stringify({ share, reached, listed, write, after, plans }));
				expect({ reached, unbounded: unboundedPlans(explained), write, after }).toEqual({
					reached: "held",
					unbounded: [],
					write: "committed",
					after: "committed",
				});
				// The rows the lock took are the directory's, all of them: the delete took exactly those and the session's own.
				expect(await db.paths()).toEqual(outside);
			} finally {
				await writer.end();
			}
		},
		60_000,
	);
}

// A directory delete on MySQL and MariaDB, held open after its last statement and before its COMMIT, and then its
// orphan check (#deleteOrphansAfter: the transaction of its own, after that COMMIT, that deletes the blobs no reference
// names any more), held the same way, must let every write of another session outside its directory go through, at
// READ COMMITTED and REPEATABLE READ, but for the locks the store takes by design, each named where it is asserted,
// with its reason:
// - at REPEATABLE READ, the delete's lock of the directory's key range in the session and parts tables: its rows, the
//   gaps between them, the gap before the first and the gap after the last, up to the nearest row outside it on each
//   side (MariaDB 11.8 locks the row after it, `<dir>0.jsonl`, too). The range runs from the stem, so `<dir> b.jsonl`
//   and `<dir>-x/…` lie inside it (see DialectQueries.deleteStagedUnder).
// - at both levels, in both transactions, the rows of the blobs the deleted sessions named, exclusive. A write that
//   adds a reference to one of them holds its row shared first, so it waits there; the check then reads the reference
//   that write committed, and keeps the row.
// The rows below judge a delete by what the server did, over a store whose tables hold hundreds of rows under the
// directory and as many beside it:
// - The neighbour matrix, the main assertion. While the delete is held, and then its orphan check, another connection
//   runs each write a store makes, one at a time with a one-second lock wait, at the keys next to the directory in
//   every key of every table the delete changes, and at the blobs whose hashes sort next to the delete's blobs. Each
//   must commit. The same writes commit before the delete starts and after the check commits, and while the delete is
//   held a write to a row of the directory waits in every table: a lock the matrix can see. The delete's blobs are an
//   hour old, past the store's grace, so the check reads their references (a younger blob it keeps without a read).
//   Each phase inserts at keys of its own (paths, blob hashes) and moves an id row's session id to a value of its own,
//   so no write takes back an entry an earlier phase marked deleted, which InnoDB keeps until purge removes it,
//   without the insert lock of its gap; a row checks that no such key repeats. Each insert's key is also nearer than
//   any earlier phase's to the range or the blob it lies above or below, so no such entry sits between the key and
//   the range (see phaseKey). The matrix runs at each level as it comes and with purge held off: another connection's
//   snapshot, opened before the first phase and rolled back before the last, keeps every entry the phases mark
//   deleted, which the row checks by reading through the snapshot a row the delete took.
// - The lock census, a diagnostic. While the delete is held, another connection asks for every row outside the
//   directory `FOR UPDATE SKIP LOCKED`, by each table's primary key: a row it finds and does not get is a row another
//   transaction holds. It reads by primary keys alone: on MariaDB 11.8 its reads by the sha256 key and the session id
//   key each locked 403 rows of the directory.
// - The tripwire, at READ COMMITTED. From before the delete starts until it is held, a third connection holds every
//   other row outside the directory by its primary key. A locking read of the delete that steps onto one of them waits
//   for it, which INNODB_TRX shows. At READ COMMITTED InnoDB releases the lock of a row a statement read and did not
//   match, so once that statement is done the census cannot see the row; the tripwire sees the statement step onto
//   it. At REPEATABLE READ the delete keeps every lock it takes to its COMMIT, and the census sees them all.
// - The counters. Every statement the store sends, whatever its words, runs between two reads of its own connection's
//   counters, on a connection nothing else uses meanwhile. The server must have run that one statement in the window;
//   and a statement it did not run as a SELECT must have stepped through no more rows than the rows of the directory
//   it took, plus STEP_SLACK. At READ COMMITTED a DELETE or an UPDATE on MySQL 8.4 reads a row another transaction
//   holds, and does not match, without waiting for it (a semi-consistent read), so the tripwire cannot see such a
//   statement step past its rows; on both servers it then releases the lock of each row it did not match, so the
//   census cannot either; the counters can. A SELECT may step through any rows: a plain one locks none, and a locking
//   one meets the tripwire on each row outside the directory it steps onto, at both levels.
// What these cannot see:
// - A lock at a key the matrix does not write, of a kind the census and the tripwire cannot see: a gap, or at READ
//   COMMITTED on MySQL a shared lock taken through the sha256 key or the session id key on an entry the statement does
//   not match (the census and the tripwire use primary keys alone; MariaDB keeps such a lock at READ COMMITTED, and
//   the census sees its row). No statement of the delete or its orphan check reads those keys with a lock: the check
//   reads the sha256 key without one, and the delete deletes the id rows by their primary key.
// - A read that skips locked rows (`SKIP LOCKED`) is seen only at REPEATABLE READ (a control case below). No statement
//   of the delete is one.
// - At READ COMMITTED, a DELETE or an UPDATE that steps through STEP_SLACK rows or fewer past its rows onto rows it does
//   not match. The staged parts' DELETE steps through 4 rows for 1, the most of any statement: one row of headroom. At
//   REPEATABLE READ it keeps those locks, and the census and the matrix see them.

/** Whether a delete of {@link FILE} takes `path`: the session's own file or its staging, or a path under its directory. */
function inDirectory(path: string): boolean {
	return path === FILE || path.startsWith(`${FILE}#`) || path.startsWith(`${STEM}/`);
}

/**
 * A statement a client sent while {@link audited}, with what its connection's counters, read just before and just after
 * it on that connection, say the server did: `steps`, the rows the server read after positioning on each key or range
 * (Handler_read_next and Handler_read_prev, the next or previous entry of an index; Handler_read_rnd, a row by its
 * position; Handler_read_rnd_next, the next row of a scan); `taken`, the rows of the directory it took (the rows it
 * deleted or updated, Handler_delete and Handler_update, and the rows it returned whose `path` is one
 * {@link inDirectory} takes); `statements`, how many statements the server ran in the window (Questions): one, or the
 * window held more than the statement; and `select`, whether the server ran it as a SELECT and as nothing that writes
 * or runs other statements (see {@link WRITES}). `connection` is the connection's CONNECTION_ID(), `error` what the
 * statement failed with.
 */
interface AuditedStatement extends SentStatement {
	connection?: number;
	steps?: number;
	taken?: number;
	statements?: number;
	select?: boolean;
	error?: string;
}

/**
 * The statement counters of the kinds of statement that write rows, or run statements of their own: a window that moves
 * none of these and moves Com_select ran a SELECT, whose locks only a locking read takes, and the tripwire and the
 * census see each row outside the directory such a read steps onto or locks, at both levels.
 */
const WRITES = [
	"Com_delete",
	"Com_delete_multi",
	"Com_update",
	"Com_update_multi",
	"Com_insert",
	"Com_insert_select",
	"Com_replace",
	"Com_replace_select",
	"Com_set_option",
	"Com_call_procedure",
	"Com_execute_sql",
] as const;
/** The counters {@link audited} reads around each statement (see {@link AuditedStatement}). */
const COUNTERS = [
	"Handler_read_next",
	"Handler_read_prev",
	"Handler_read_rnd",
	"Handler_read_rnd_next",
	"Handler_delete",
	"Handler_update",
	"Questions",
	"Com_select",
	...WRITES,
] as const;
type Counters = Record<(typeof COUNTERS)[number], number>;

/** `executor`'s connection's {@link COUNTERS}; one the server does not report, or reports as no number, is UNKNOWN. */
async function readCounters(executor: SqlSessionStorageTransaction): Promise<Counters> {
	const names = COUNTERS.map(name => `'${name}'`).join(", ");
	const rows = (await executor.unsafe(`SHOW SESSION STATUS WHERE Variable_name IN (${names})`)) as Array<
		Record<string, unknown>
	>;
	const found = new Map(rows.map(row => [String(row.Variable_name), Number(row.Value)]));
	const counts = {} as Counters;
	for (const name of COUNTERS) {
		const value = found.get(name);
		if (value === undefined || !Number.isFinite(value)) throw new Error(`UNKNOWN: the server reports no ${name}`);
		counts[name] = value;
	}
	return counts;
}

/** Each counter of `after` less the same counter of each of `before`. */
function less(after: Counters, ...before: Counters[]): Counters {
	return Object.fromEntries(
		COUNTERS.map(name => [name, before.reduce((left, counts) => left - counts[name], after[name])]),
	) as Counters;
}

/**
 * What one read of the counters adds to them on its own connection (its own Questions, and the rows of any table the
 * server reads to answer it): three reads in a row on `executor`, whose two differences must agree, else UNKNOWN.
 */
async function counterReadCost(executor: SqlSessionStorageTransaction): Promise<Counters> {
	const first = await readCounters(executor);
	const second = await readCounters(executor);
	const third = await readCounters(executor);
	const [one, two] = [less(second, first), less(third, second)];
	if (COUNTERS.some(name => one[name] !== two[name]))
		throw new Error(`UNKNOWN: a counter read costs ${JSON.stringify(one)}, then ${JSON.stringify(two)}`);
	return one;
}

/**
 * `client`, which, while `on()`, records every statement the store sends through it into `into`, whatever its words,
 * and runs each between two reads of its connection's counters on that connection (see {@link AuditedStatement}): a
 * statement of a transaction or of a reserved connection there, a statement sent alone on a connection it reserves for
 * that statement. Statements of one connection run one at a time, so none lands in another's window.
 */
function audited(
	client: SqlSessionStorageClient,
	into: AuditedStatement[],
	on: () => boolean,
): SqlSessionStorageClient {
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => {
		let queue: Promise<unknown> = Promise.resolve();
		let setup: Promise<{ connection: number; cost: Counters }> | undefined;
		const measured = async (
			sent: AuditedStatement,
			query: string,
			values: unknown[] | undefined,
		): Promise<SqlSessionStorageResult> => {
			setup ??= (async () => {
				const [row] = (await executor.unsafe("SELECT CONNECTION_ID() AS id")) as Array<Record<string, unknown>>;
				return { connection: Number(row?.id), cost: await counterReadCost(executor) };
			})();
			const { connection, cost } = await setup;
			sent.connection = connection;
			const before = await readCounters(executor);
			let result: SqlSessionStorageResult | undefined;
			let failure: { error: unknown } | undefined;
			try {
				result = await (values === undefined ? executor.unsafe(query) : executor.unsafe(query, values));
			} catch (error) {
				failure = { error };
				sent.error = String(error).slice(0, 160);
			}
			const window = less(await readCounters(executor), before, cost);
			sent.steps =
				window.Handler_read_next +
				window.Handler_read_prev +
				window.Handler_read_rnd +
				window.Handler_read_rnd_next;
			sent.statements = window.Questions;
			sent.select = window.Com_select > 0 && WRITES.every(name => window[name] === 0);
			const returned = (Array.isArray(result) ? (result as unknown[]) : []).filter(row => {
				const path = (row as { path?: unknown } | null)?.path;
				return typeof path === "string" && inDirectory(path);
			});
			sent.taken = window.Handler_delete + window.Handler_update + returned.length;
			if (failure) throw failure.error;
			return result as SqlSessionStorageResult;
		};
		return {
			unsafe(query, values) {
				if (!on()) return executor.unsafe(query, values);
				const sent: AuditedStatement = { sql: query, values: [...(values ?? [])] };
				into.push(sent);
				const run = queue.then(() => measured(sent, query, values));
				queue = run.catch(() => undefined);
				return run;
			},
		};
	};
	const reserve = client.reserve?.bind(client);
	return {
		options: client.options,
		async unsafe(query, values) {
			if (!on()) return client.unsafe(query, values);
			if (!reserve)
				throw new Error("UNKNOWN: the client has no reserve(), so a statement sent alone has no connection");
			const connection = await reserve();
			try {
				return await exec(connection).unsafe(query, values);
			} finally {
				await connection.release();
			}
		},
		transaction: callback => client.transaction(transaction => callback(exec(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => exec(connection)),
	};
}

/**
 * Rows a statement the server did not run as a SELECT may step through beyond the rows of the directory it takes: the
 * two siblings that sort inside the directory's key range (`<dir> b.jsonl`, `<dir>-x/…`), the session's own file there
 * when the statement does not take it, and the one row a range reads past its end. Measured at the clean store: the
 * DELETE of the staged parts under the directory steps through 4 rows for 1, a DELETE of 100 paths' parts through 100,
 * one past each path, and a DELETE by unique keys through none.
 */
const STEP_SLACK = 4;

/** The errors of a statement the server refused a lock: NOWAIT (MySQL 3572), or a lock wait that ran out (1205). */
const LOCK_REFUSED = /lock\(s\) could not be acquired immediately|Lock wait timeout exceeded/i;

/**
 * What the counters say is wrong with each statement of `audited`: no counters, a window that held more than the
 * statement, or, for a statement the server did not run as a SELECT, more steps than the rows of the directory it took
 * plus {@link STEP_SLACK}. A SELECT may step through any rows: a plain one locks none, and a locking one waits at the
 * tripwire for each row outside the directory it steps onto.
 */
function auditFindings(audited: readonly AuditedStatement[]): string[] {
	return audited.flatMap(({ sql, steps, taken, statements, select, error }) => {
		const what = sql.slice(0, 100);
		if (steps === undefined || taken === undefined || statements === undefined)
			return [`${what} :: UNKNOWN: not measured${error ? ` (${error})` : ""}`];
		return [
			...(statements === 1 ? [] : [`${what} :: ${statements} statements in its window`]),
			...(!select && steps > taken + STEP_SLACK ? [`${what} :: steps ${steps}, taken ${taken}`] : []),
		];
	});
}

/** The session rows outside the deleted directory, written through the store: one sorts before it, one after. */
const AROUND = ["/outer/left.jsonl", "/z/right.jsonl"];
/** 399 more session rows under the directory, each with a part, a reference and an id row. */
const BULK = Array.from({ length: 399 }, (_, index) => `${STEM}/bulk/${String(index).padStart(4, "0")}.jsonl`);
/**
 * 120 session rows on each side of the directory in its project directory, each with a part, a reference and an id
 * row, next to the directory in key order: no row sorts between the left ones and the directory's key range,
 * and only `<dir>0.jsonl` between that range and the right ones. A range of the directory's that runs past it on either
 * side reads these first, and soon steps through more rows than {@link STEP_SLACK} allows.
 */
const [NEAR_LEFT, NEAR_RIGHT] = ["000Z", "002Z"].map(stamp =>
	Array.from(
		{ length: 120 },
		(_, index) => `/sessions/p/2026-12-05T00-00-00-${stamp}_near-${String(index).padStart(4, "0")}.jsonl`,
	),
) as [string[], string[]];
/**
 * 48 session rows outside the project directory, each with a part, a reference and an id row: 24 under
 * `/outer/far/`, which sort before `/outer/left.jsonl` and every path under `/sessions/`, and 24 under `/z/far/`, which
 * sort after every path under `/sessions/` and before `/z/right.jsonl`. Other rows lie between them and the directory,
 * so a range that runs past the directory reaches {@link NEAR_LEFT} or {@link NEAR_RIGHT} first; these fill the rest of
 * each table for a scan or a broad range to step through.
 */
const FAR = ["/outer/far", "/z/far"].flatMap(head =>
	Array.from({ length: 24 }, (_, index) => `${head}/${String(index).padStart(4, "0")}.jsonl`),
);

/**
 * Fill `store` for a directory delete of {@link FILE}: the session, {@link UNDER}, {@link BESIDE} and {@link AROUND}
 * written through the store with a reference to one blob, {@link BULK} and a staged part under the directory and
 * {@link FAR}, {@link NEAR_LEFT} and {@link NEAR_RIGHT} outside it inserted beside them, and fresh statistics on every
 * table. Returns the paths outside the directory, which the delete keeps, sorted.
 */
async function fillDirectory(db: LeaseDb, store: SqlSessionStorage): Promise<string[]> {
	const image = Buffer.alloc(2048, 9);
	const hash = new Bun.SHA256().update(image).digest("hex");
	store.blobTier.store(hash, image, "image/png");
	await store.drain();
	for (const file of [FILE, ...UNDER, ...BESIDE, ...AROUND])
		await store.writeText(file, transcript(ID, `blob:sha256:${hash}`));
	await store.drain();
	const inserted = [...BULK, ...FAR, ...NEAR_LEFT, ...NEAR_RIGHT];
	const insert = async (relation: string, columns: string, row: (path: string, index: number) => unknown[]) => {
		const width = row(inserted[0] ?? "", 0).length;
		for (let start = 0; start < inserted.length; start += 100) {
			const batch = inserted.slice(start, start + 100);
			const tuples = batch.map(
				(_, index) =>
					`(${Array.from({ length: width }, (_, column) => `@${index * width + column + 1}`).join(", ")})`,
			);
			await db.sql(
				`INSERT INTO ${relation} (${columns}) VALUES ${tuples.join(", ")}`,
				batch.flatMap((path, index) => row(path, start + index)),
			);
		}
	};
	await insert(db.table, "path, content, mtime_ms, byte_len", path => [path, "", 0, 0]);
	await insert(`${db.table}_parts`, "path, start_offset, content", path => [path, 0, ""]);
	await insert(`${db.table}_refs`, "path, sha256", path => [path, hash]);
	await insert(`${db.table}_ids`, "path, session_id", (path, index) => [
		path,
		`01a1f600-0000-7000-8000-${String(index).padStart(12, "0")}`,
	]);
	await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, 0, 'staged')`, [
		`${STEM}/Unpublished.jsonl#staging-1796462400000-dead`,
	]);
	for (const suffix of ["", "_parts", "_refs", "_ids"]) await db.sql(`ANALYZE TABLE ${db.table}${suffix}`);
	return [...BESIDE, ...AROUND, ...FAR, ...NEAR_LEFT, ...NEAR_RIGHT].sort();
}

/** One read of the rows of some keys, by one key of a table: `index` names the table's suffix and the key. */
interface KeyRead {
	index: string;
	sql: string;
	values: unknown[];
}

/**
 * The reads of the rows at `paths`, one by each table's primary key; each answers the rows' `path` and the rest of
 * their key `k`, and names its key (FORCE INDEX). The census and the tripwire read only by primary keys: on MariaDB
 * 11.8 the census's reads by the references' sha256 key and the ids' session id key each kept locks on 403 rows of the
 * directory, and a long list of paths read unforced was a scan of the table there, whose locking read kept locks on
 * rows of the directory (the main row's control of the tripwire). `extra` names more tables, by their suffix, whose
 * primary key is `path` alone (the controls' probe table).
 */
function keyReads(db: LeaseDb, paths: readonly string[], extra: readonly string[] = []): KeyRead[] {
	const table = db.table;
	const marks = Array.from({ length: paths.length }, () => "?").join(", ");
	const byPath = (index: string, column: string): KeyRead => ({
		index,
		sql: `SELECT path, ${column} AS k FROM ${table}${index} FORCE INDEX (PRIMARY) WHERE path IN (${marks})`,
		values: [...paths],
	});
	return [
		byPath("", "''"),
		byPath("_parts", "start_offset"),
		...extra.map(suffix => byPath(suffix, "''")),
		byPath("_ids", "''"),
		byPath("_refs", "sha256"),
	];
}

/**
 * A connection beside the store's, with its CONNECTION_ID(); at READ COMMITTED, which takes no gap lock, with `rc`,
 * and otherwise at the level the fixture's stores run at (`db.isolation`), set for its own session alone.
 */
async function sideConnection(
	db: LeaseDb,
	rc = true,
): Promise<{ connection: ReservedSQL; id: number; end(): Promise<void> }> {
	const client = new SQL({ url: db.dsn, max: 1 });
	const connection = await client.reserve();
	const level = rc ? "READ COMMITTED" : db.isolation;
	if (level) await connection.unsafe(`SET SESSION TRANSACTION ISOLATION LEVEL ${level}`);
	const [row] = (await connection.unsafe("SELECT CONNECTION_ID() AS id")) as Array<Record<string, unknown>>;
	return {
		connection,
		id: Number(row?.id),
		async end() {
			await connection.unsafe("ROLLBACK").catch(() => undefined);
			connection.release();
			await client.end();
		},
	};
}

/**
 * The premise of a row at `isolation`: the transactions of a store `db` opens run at that level, as a committed update
 * on another connection shows (see mysqlIsolationReads); the fixture sets it for each transaction, and the server's
 * default stays as it is for every other test.
 */
async function expectIsolation(db: LeaseDb, isolation: MySqlTestIsolation): Promise<void> {
	let opened: SqlSessionStorageClient | undefined;
	await db.open({
		claims: false,
		load: false,
		wrap: client => {
			opened = client;
			return client;
		},
	});
	if (!opened) throw new Error("UNKNOWN: the store opened no client");
	expect(await mysqlIsolationReads(opened, db.table)).toEqual(
		isolation === "READ COMMITTED" ? ["before", "after"] : ["before", "before"],
	);
}

/** A row outside the directory that the census found and could not lock: the key it asked by, the row's path and key. */
interface Refusal {
	index: string;
	path: string;
	key: string;
}

/**
 * The lock census on `side`: each read of `reads` once plainly and once `FOR UPDATE SKIP LOCKED`, in one transaction.
 * A row the first finds and the second skips is one another transaction holds. `asked` counts the rows each read
 * found: a read that found none enumerated nothing and can see no lock.
 */
async function lockCensus(
	side: ReservedSQL,
	reads: readonly KeyRead[],
): Promise<{ asked: Record<string, number>; refused: Refusal[] }> {
	const asked: Record<string, number> = {};
	const refused: Refusal[] = [];
	const keyOf = (row: Record<string, unknown>) => `${row.path} ${row.k}`;
	for (const { index, sql, values } of reads) {
		await side.unsafe("START TRANSACTION");
		try {
			const found = (await side.unsafe(sql, values)) as Array<Record<string, unknown>>;
			const free = (await side.unsafe(`${sql} FOR UPDATE SKIP LOCKED`, values)) as Array<Record<string, unknown>>;
			const got = new Set(free.map(keyOf));
			asked[index] = found.length;
			for (const row of found)
				if (!got.has(keyOf(row))) refused.push({ index, path: String(row.path), key: keyOf(row) });
		} finally {
			await side.unsafe("ROLLBACK");
		}
	}
	return { asked, refused };
}

/** The tripwire: the rows a connection holds `FOR UPDATE` until it is released, with how many each read held. */
interface Tripwire {
	held: Record<string, number>;
	released: boolean;
	release(): Promise<void>;
}

/**
 * A {@link Tripwire} on `side`, holding every row of `reads`. A statement that takes an exclusive lock through a
 * secondary key also locks the row's primary key entry, which the tripwire holds.
 */
async function tripwire(side: ReservedSQL, reads: readonly KeyRead[]): Promise<Tripwire> {
	await side.unsafe("START TRANSACTION");
	const held: Record<string, number> = {};
	for (const { index, sql, values } of reads) {
		held[index] = ((await side.unsafe(`${sql} FOR UPDATE`, values)) as unknown[]).length;
	}
	const wire: Tripwire = {
		held,
		released: false,
		async release() {
			if (wire.released) return;
			wire.released = true;
			await side.unsafe("ROLLBACK");
		},
	};
	return wire;
}

/** A connection that waited for a row lock, and the statement it waited in. */
interface LockWait {
	connection: number;
	query: string;
}

/** The connections of the server that wait for a row lock now (INFORMATION_SCHEMA.INNODB_TRX). */
async function lockWaits(watcher: ReservedSQL): Promise<LockWait[]> {
	const rows = (await watcher.unsafe(
		"SELECT trx_mysql_thread_id AS id, trx_query AS query FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT'",
	)) as Array<Record<string, unknown>>;
	return rows.map(row => ({ connection: Number(row.id), query: String(row.query).slice(0, 120) }));
}

/**
 * `work`'s outcome. Until it settles, `watcher` reads every 200 ms which connections wait for a row lock (INNODB_TRX
 * refreshes at most every 100 ms); the first time it sees any, it adds them to `waits` and releases `wire`, so that
 * `work` can go on.
 */
async function watched<T>(
	work: Promise<T>,
	watcher: ReservedSQL,
	wire: Tripwire | undefined,
	waits: LockWait[],
): Promise<T> {
	let settled = false;
	const done = work.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	while (!settled) {
		await Promise.race([done, Bun.sleep(200)]);
		if (settled || !wire || wire.released) continue;
		const seen = await lockWaits(watcher);
		if (seen.length === 0) continue;
		waits.push(...seen);
		await wire.release();
	}
	return work;
}

for (const isolation of ["READ COMMITTED", "REPEATABLE READ"] as const) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a directory delete locks and steps through no row outside its directory, on mysql at ${isolation}`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "", { isolation });
			await expectIsolation(db, isolation);
			const statements: AuditedStatement[] = [];
			let on = false;
			let held: HeldClient | undefined;
			const store = await db.open({
				claims: false,
				wrap: client => {
					held = heldBeforeCommit(client, LOCK_UNDER, []);
					return audited(held.client, statements, () => on);
				},
			});
			const gate = held;
			if (!gate) throw new Error("the deleting store's client was not held");
			const outside = await fillDirectory(db, store);
			const reads = keyReads(db, outside);
			const census = await sideConnection(db);
			const wire = await sideConnection(db);
			const watcher = await sideConnection(db);
			const asker = await sideConnection(db);
			try {
				// At READ COMMITTED the tripwire holds every row outside the directory but the siblings inside the
				// directory's key range, which the store reads by design.
				// At REPEATABLE READ the delete keeps every lock it takes until it commits, so the census sees them all;
				// there the tripwire would only hide the rows of a read that skips locked rows.
				const tripped =
					isolation === "READ COMMITTED"
						? await tripwire(
								wire.connection,
								keyReads(
									db,
									outside.filter(path => !BESIDE.includes(path)),
								),
							)
						: undefined;
				// The tripwire's own control: it holds no row of the directory, which the delete must take.
				const inside = keyReads(db, [FILE, ...UNDER, ...BULK]);
				const leaked = await lockCensus(census.connection, inside);
				const waits: LockWait[] = [];
				let reached = "";
				let control: number[] | string = "not run";
				let whileHeld: Refusal[] = [];
				gate.close();
				on = true;
				const deleting = store.deleteSessionWithArtifacts(FILE);
				try {
					reached = await watched(
						Promise.race([gate.paused().then(() => "held"), deleting.then(() => "finished")]),
						watcher.connection,
						tripped,
						waits,
					);
					if (reached === "held" && waits.length > 0) control = "not run: the delete waited";
					else if (reached === "held" && tripped) {
						// The tripwire's control, in this run: a fourth connection's read of a row it holds shows as a wait.
						const asked: LockWait[] = [];
						await asker.connection.unsafe("START TRANSACTION");
						try {
							await watched(
								asker.connection.unsafe(`SELECT path FROM ${db.table}_ids WHERE path = ? FOR UPDATE`, [
									NEAR_RIGHT[0],
								]),
								watcher.connection,
								tripped,
								asked,
							);
						} finally {
							await asker.connection.unsafe("ROLLBACK");
						}
						control = asked.map(({ connection }) => connection);
					}
					await tripped?.release();
					if (reached === "held") whileHeld = (await lockCensus(census.connection, reads)).refused;
				} finally {
					await tripped?.release();
					gate.open();
				}
				await deleting;
				await store.drain();
				on = false;
				const after = await lockCensus(census.connection, reads);
				// The census's control: a row a third connection holds is refused.
				const controlPath = NEAR_RIGHT[0] ?? "";
				await asker.connection.unsafe("START TRANSACTION");
				let byThird: Refusal[] = [];
				try {
					await asker.connection.unsafe(`SELECT path FROM ${db.table}_ids WHERE path = ? FOR UPDATE`, [
						controlPath,
					]);
					byThird = (await lockCensus(census.connection, reads)).refused;
				} finally {
					await asker.connection.unsafe("ROLLBACK");
				}
				// The store's known locks: at REPEATABLE READ the siblings inside the directory's key range in the session
				// and parts tables, and on MariaDB the first row past that range, `<dir>0.jsonl`.
				const held = BESIDE.filter(path => path !== `${STEM}0.jsonl` || db.server === "mariadb");
				const allowed = ({ index, path }: Refusal): boolean =>
					isolation === "REPEATABLE READ" && ["", "_parts"].includes(index) && held.includes(path);
				const findings = auditFindings(statements);
				const lock = statements.find(({ sql }) => LOCK_UNDER.test(sql));
				// Each statement shape, how many times it ran, and the most steps, rows taken and window statements of a run.
				const shapes: Record<string, { runs: number; steps: number; taken: number; statements: number }> = {};
				for (const { sql, steps, taken, statements: window } of statements) {
					const shape = (shapes[sql.slice(0, 90)] ??= { runs: 0, steps: 0, taken: 0, statements: 0 });
					shape.runs += 1;
					shape.steps = Math.max(shape.steps, steps ?? Number.NaN);
					shape.taken = Math.max(shape.taken, taken ?? Number.NaN);
					shape.statements = Math.max(shape.statements, window ?? Number.NaN);
				}
				console.log(
					"DIRECTORY_DELETE_AUDIT",
					JSON.stringify({
						server: db.server,
						isolation,
						reached,
						waits,
						control,
						asker: asker.id,
						tripwire: tripped?.held,
						leaked: { asked: leaked.asked, refused: leaked.refused.slice(0, 8) },
						whileHeld: whileHeld.map(({ index, path }) => `${index} ${path}`),
						asked: after.asked,
						afterCommit: after.refused.length,
						byThird: byThird.map(({ index, path }) => `${index} ${path}`),
						captured: statements.length,
						lockSteps: lock?.steps,
						lockTaken: lock?.taken,
						findings: findings.slice(0, 20),
						shapes,
					}),
				);
				expect(reached).toBe("held");
				expect({ waits, control }).toEqual({
					waits: [],
					control: isolation === "READ COMMITTED" ? [asker.id] : "not run",
				});
				// Every read enumerated rows, and the tripwire held rows by every key: an empty one sees no lock.
				expect(Object.keys(after.asked).sort()).toEqual(reads.map(({ index }) => index).sort());
				expect(Object.values(after.asked).filter(count => count === 0)).toEqual([]);
				expect(Object.keys(tripped?.held ?? {}).length).toBe(isolation === "READ COMMITTED" ? reads.length : 0);
				expect(Object.values(tripped?.held ?? {}).filter(count => count === 0)).toEqual([]);
				expect(Object.values(leaked.asked).filter(count => count === 0)).toEqual([]);
				expect(leaked.refused).toEqual([]);
				expect(whileHeld.filter(entry => !allowed(entry)).map(({ index, path }) => `${index} ${path}`)).toEqual([]);
				expect(after.refused).toEqual([]);
				expect(byThird.map(({ index, path }) => `${index} ${path}`)).toEqual([`_ids ${controlPath}`]);
				// The counters see the lock of the session rows step through the directory: an empty window would pass.
				expect(lock?.steps).toBeGreaterThanOrEqual(BULK.length);
				expect(findings).toEqual([]);
				expect((await db.paths()).sort()).toEqual(outside);
				for (const suffix of ["_parts", "_refs", "_ids"]) {
					const paths = await db.sql(`SELECT DISTINCT path FROM ${db.table}${suffix}`);
					expect(paths.map(row => String(row.path)).sort()).toEqual(outside);
				}
			} finally {
				for (const side of [census, wire, watcher, asker]) await side.end();
			}
		},
		120_000,
	);
}

/**
 * The paths next to the directory of {@link FILE} in key order, none under it: the key of a row of the session, parts
 * (at offset 0) and id tables. "row below" is the last row before the directory's key range and "gap below" a
 * new path between it and the range; "sibling row", "sibling directory row" and "sibling gap" lie inside the range,
 * outside the directory; "gap above" lies between the range and "<dir>0.jsonl", the first row after it; "gap past
 * <dir>0.jsonl" and "row above" follow; "parent directory's file" is the file of the directory's parent directory,
 * which holds no row (each phase writes a path of its own beside it, see {@link NEW_KEYS}).
 */
const NEXT_TO = [
	{ key: "row below", path: NEAR_LEFT.at(-1) ?? "" },
	{ key: "gap below", path: "/sessions/p/2026-12-05T00-00-00-001Z_0.jsonl" },
	{ key: "sibling row", path: `${STEM} b.jsonl` },
	{ key: "sibling directory row", path: `${STEM}-x/Keep.jsonl` },
	{ key: "sibling gap", path: `${STEM} c.jsonl` },
	{ key: "gap above", path: `${STEM}0-a.jsonl` },
	{ key: "<dir>0.jsonl", path: `${STEM}0.jsonl` },
	{ key: "gap past <dir>0.jsonl", path: `${STEM}1.jsonl` },
	{ key: "row above", path: NEAR_RIGHT[0] ?? "" },
	{ key: "parent directory's file", path: "/sessions/p.jsonl" },
] as const;
/** A session id that sorts before every id of {@link fillDirectory}'s rows, the directory's lowest among them. */
const SID_BELOW = "01a1f600-0000-7000-8000-00000000000";
/** A session id between the directory's highest ({@link BULK}'s last) and the next, {@link FAR}'s first row's. */
const SID_ABOVE = "01a1f600-0000-7000-8000-0000000003985";
/**
 * The session id that phase `phase` moves an id row to above the directory's highest: between that id and
 * {@link SID_ABOVE}, and nearer the directory's highest each phase (`…3984` to `…3981`), as {@link phaseKey} does.
 */
function sidAbove(phase: number): string {
	return `01a1f600-0000-7000-8000-000000000398${5 - phase}`;
}
/** The file a second store writes, naming the blob only the directory named, while the delete is held. */
const NAMING = "/z/naming.jsonl";

/** The blobs of the neighbour matrix: the one every session names, one only the directory names, and one none names. */
interface MatrixBlobs {
	shared: string;
	alone: string;
	aloneImage: Buffer;
	other: string;
	otherImage: Buffer;
}

/** `hash` moved by `by` as a 256-bit number: the hash that sorts right before or after it. */
function hashNextTo(hash: string, by: bigint): string {
	return (BigInt(`0x${hash}`) + by).toString(16).padStart(64, "0");
}

/**
 * Over a store {@link fillDirectory} filled: {@link UNDER}'s first file names a second blob, alone, and a third blob's
 * row is there with no reference.
 */
async function matrixBlobs(db: LeaseDb, store: SqlSessionStorage): Promise<MatrixBlobs> {
	const [aloneImage, otherImage] = [Buffer.alloc(2048, 5), Buffer.alloc(2048, 6)];
	const [alone, other] = [aloneImage, otherImage].map(image => new Bun.SHA256().update(image).digest("hex")) as [
		string,
		string,
	];
	store.blobTier.store(alone, aloneImage, "image/png");
	store.blobTier.store(other, otherImage, "image/png");
	await store.drain();
	await store.writeText(UNDER[0] ?? "", transcript(ID, `blob:sha256:${alone}`));
	await store.drain();
	return {
		shared: new Bun.SHA256().update(Buffer.alloc(2048, 9)).digest("hex"),
		alone,
		aloneImage,
		other,
		otherImage,
	};
}

/** A write of the neighbour matrix: one statement a store sends, run alone, which commits on its own. */
interface NeighbourWrite {
	/** The table's suffix, the key the write lands at, and what it does there; `what` names all three. */
	table: string;
	key: string;
	op: string;
	what: string;
	sql: string;
	values: unknown[];
}

/**
 * The keys of {@link NEXT_TO} that hold no row: the matrix inserts there, and each phase at a key of its own. The
 * value says whether the key lies above the directory's key range (or above `<dir>0.jsonl`, the end of a range one
 * character longer) rather than below it or inside it.
 */
const NEW_KEYS: ReadonlyMap<string, boolean> = new Map([
	["gap below", false],
	["sibling gap", false],
	["gap above", true],
	["gap past <dir>0.jsonl", true],
	["parent directory's file", false],
]);

/**
 * `path` as phase `phase` (1 before the delete, 2 while it is held, 3 while its orphan check is held, 4 after)
 * writes it at a new key of its own, in the same gap as every other phase's, and nearer than any earlier phase's key
 * to the range it lies `above` or below. A key an earlier phase inserted and deleted stays in its indexes, marked
 * deleted, until InnoDB purges it; whether a purge came first is a race. An insert at that same key takes the marked
 * entry back without the insert lock of the gap, so it would not wait for a gap lock that an insert at a fresh key
 * waits for. And a locking read of a range locks the gap before its first entry, back to the entry before it, and the
 * first entry past it, marked deleted or not, with the gap before that entry (MySQL 8.4 that gap alone): a key below
 * an earlier phase's marked entry under the range, or above one over it, lies outside the lock. So below a range (or
 * a blob's entries) each phase's key sorts after the earlier ones (`-1` to `-4`), and above one, before them (`-4`
 * to `-1`).
 */
function phaseKey(path: string, phase: number, above = false): string {
	return path.replace(/\.jsonl$/, `-${above ? 5 - phase : phase}.jsonl`);
}

/**
 * The neighbour matrix of phase `phase` over a filled store: at each key of {@link NEXT_TO} in the session, parts
 * and id tables, a row there is updated, deleted and inserted again as `saved` holds it, and a new key is
 * inserted, updated and deleted; then the id rows at the session ids next to the directory's, the references next to
 * the directory's in both of the reference table's keys and those of the blobs next to its blobs, and the blob rows.
 * So each table is as it was after the writes, whichever of them commit. Every key a write inserts at, and every
 * session id an update moves an id row to, is the phase's own ({@link phaseKey}, {@link sidAbove}, the blob hashes);
 * a write's `what` is the same in every phase.
 */
function neighbourWrites(
	db: LeaseDb,
	saved: ReadonlyMap<string, Record<string, unknown>>,
	blobs: MatrixBlobs,
	firstRef: string,
	phase: number,
): NeighbourWrite[] {
	const t = db.table;
	const nextTo = NEXT_TO.map(({ key, path }) => ({
		key,
		path: NEW_KEYS.has(key) ? phaseKey(path, phase, NEW_KEYS.get(key)) : path,
	}));
	const writes: NeighbourWrite[] = [];
	const add = (table: string, key: string, op: string, sql: string, values: unknown[]): void => {
		writes.push({ table, key, op, what: `${table || "sessions"} ${key}: ${op}`, sql, values });
	};
	// A row there again as it was: every column it had.
	const insertAgain = (table: string, key: string, row: Record<string, unknown>): void => {
		const columns = Object.keys(row);
		add(
			table,
			key,
			"insert again",
			`INSERT INTO ${t}${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
			columns.map(column => row[column]),
		);
	};
	for (const { key, path } of nextTo) {
		const tables = [
			{
				table: "",
				insert: [`INSERT INTO ${t} (path, content, mtime_ms, byte_len) VALUES (?, '', 0, 0)`, [path]],
				update: [`UPDATE ${t} SET mtime_ms = mtime_ms + 1 WHERE path = ?`, [path]],
				remove: [`DELETE FROM ${t} WHERE path = ?`, [path]],
			},
			{
				table: "_parts",
				insert: [`INSERT INTO ${t}_parts (path, start_offset, content) VALUES (?, 0, 'matrix')`, [path]],
				update: [`UPDATE ${t}_parts SET content = 'matrix' WHERE path = ? AND start_offset = 0`, [path]],
				remove: [`DELETE FROM ${t}_parts WHERE path = ? AND start_offset = 0`, [path]],
			},
			{
				table: "_ids",
				insert: [`INSERT INTO ${t}_ids (path, session_id) VALUES (?, ?)`, [path, ID]],
				update: [`UPDATE ${t}_ids SET session_id = ? WHERE path = ?`, [sidAbove(phase), path]],
				remove: [`DELETE FROM ${t}_ids WHERE path = ?`, [path]],
			},
		] as const;
		for (const { table, insert, update, remove } of tables) {
			const row = saved.get(`${table} ${path}`);
			if (row) {
				add(table, key, "update", update[0], [...update[1]]);
				add(table, key, "delete", remove[0], [...remove[1]]);
				insertAgain(table, key, row);
			} else {
				add(table, key, "insert", insert[0], [...insert[1]]);
				add(table, key, "update", update[0], [...update[1]]);
				add(table, key, "delete", remove[0], [...remove[1]]);
			}
		}
	}
	// The session id key: new id rows below the directory's lowest id, at an id it shares with rows outside it (before
	// the directory's own rows of that id), and above its highest, and the row of the next id after its highest. Each
	// phase's path is its own, rising below the directory's ids and falling above them.
	for (const [key, path, sid, moved] of [
		["session id below", phaseKey("/outer/sid-below.jsonl", phase), SID_BELOW, sidAbove(phase)],
		["session id shared", phaseKey("/outer/sid-shared.jsonl", phase), ID, SID_BELOW],
		["session id above", phaseKey("/outer/sid-above.jsonl", phase, true), SID_ABOVE, ID],
	] as const) {
		add("_ids", key, "insert", `INSERT INTO ${t}_ids (path, session_id) VALUES (?, ?)`, [path, sid]);
		add("_ids", key, "update", `UPDATE ${t}_ids SET session_id = ? WHERE path = ?`, [moved, path]);
		add("_ids", key, "delete", `DELETE FROM ${t}_ids WHERE path = ?`, [path]);
	}
	const nextId = saved.get(`_ids ${FAR[0]}`);
	if (!nextId) throw new Error(`UNKNOWN: no id row at ${FAR[0]}`);
	add("_ids", "next session id row", "update", `UPDATE ${t}_ids SET session_id = ? WHERE path = ?`, [
		sidAbove(phase),
		FAR[0],
	]);
	add("_ids", "next session id row", "delete", `DELETE FROM ${t}_ids WHERE path = ?`, [FAR[0]]);
	insertAgain("_ids", "next session id row", nextId);
	// The references: the store's own insert and delete of one.
	const insertRef = `INSERT INTO ${t}_refs (path, sha256) VALUES (?, ?) ON DUPLICATE KEY UPDATE path = path`;
	const deleteRef = `DELETE FROM ${t}_refs WHERE path = ? AND sha256 = ?`;
	const pathOf = (key: string): string => nextTo.find(entry => entry.key === key)?.path ?? "";
	for (const [key, path] of [
		["the shared blob's first other reference", firstRef],
		["row below", pathOf("row below")],
		["sibling row", pathOf("sibling row")],
		["<dir>0.jsonl", pathOf("<dir>0.jsonl")],
		["row above", pathOf("row above")],
	] as const) {
		add("_refs", key, "delete", deleteRef, [path, blobs.shared]);
		add("_refs", key, "insert again", insertRef, [path, blobs.shared]);
	}
	for (const [key, path, hash] of [
		["the shared blob, before its first reference", phaseKey("/a/new.jsonl", phase), blobs.shared],
		["the shared blob, after its last reference", phaseKey("/zz/new.jsonl", phase, true), blobs.shared],
		["the shared blob, at gap below", pathOf("gap below"), blobs.shared],
		["the shared blob, at sibling gap", pathOf("sibling gap"), blobs.shared],
		["the shared blob, at gap above", pathOf("gap above"), blobs.shared],
		["the hash before the shared blob's", phaseKey("/z/new-below.jsonl", phase), hashNextTo(blobs.shared, -1n)],
		["the hash after the shared blob's", phaseKey("/z/new-above.jsonl", phase, true), hashNextTo(blobs.shared, 1n)],
		// After the blob's entries: `/z/new-alone…` sorts after every path that names it.
		["the directory's own blob, from outside", phaseKey("/z/new-alone.jsonl", phase, true), blobs.alone],
		[
			"the hash before the directory's own blob's",
			phaseKey("/z/new-alone-below.jsonl", phase),
			hashNextTo(blobs.alone, -1n),
		],
		[
			"the hash after the directory's own blob's",
			phaseKey("/z/new-alone-above.jsonl", phase, true),
			hashNextTo(blobs.alone, 1n),
		],
	] as const) {
		add("_refs", key, "insert", insertRef, [path, hash]);
		add("_refs", key, "delete", deleteRef, [path, hash]);
	}
	// The blob rows: a write's shared lock of the rows it names, a repair of a row's bytes, and new rows next to the
	// delete's blobs, inserted as a land does and deleted as the sweep does.
	const shareLock = `SELECT sha256 FROM ${t}_blobs WHERE sha256 IN (?) ORDER BY sha256 LOCK IN SHARE MODE`;
	add("_blobs", "the shared blob", "share lock", shareLock, [blobs.shared]);
	add("_blobs", "the directory's own blob", "share lock", shareLock, [blobs.alone]);
	add("_blobs", "another blob", "share lock", shareLock, [blobs.other]);
	add("_blobs", "another blob", "repair", `UPDATE ${t}_blobs SET content = ?, byte_len = ? WHERE sha256 = ?`, [
		blobs.otherImage,
		blobs.otherImage.byteLength,
		blobs.other,
	]);
	// Each phase's hash is its own, nearer the blob each phase: below it h-4 to h-1, above it h+4 to h+1.
	const below = BigInt(phase - 5);
	const above = BigInt(5 - phase);
	for (const [key, hash] of [
		["the hash before the shared blob's", hashNextTo(blobs.shared, below)],
		["the hash after the shared blob's", hashNextTo(blobs.shared, above)],
		["the hash before the directory's own blob's", hashNextTo(blobs.alone, below)],
		["the hash after the directory's own blob's", hashNextTo(blobs.alone, above)],
	] as const) {
		add(
			"_blobs",
			key,
			"insert",
			`INSERT INTO ${t}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (?, ?, ?, ?, ?) ` +
				"ON DUPLICATE KEY UPDATE sha256 = sha256",
			[hash, blobs.otherImage, blobs.otherImage.byteLength, "image/png", Date.now()],
		);
		add("_blobs", key, "delete", `DELETE FROM ${t}_blobs WHERE sha256 IN (?)`, [hash]);
	}
	return writes;
}

/** A write to a row of the directory in each table the delete changes: while the delete is held, each must wait. */
function directoryWrites(db: LeaseDb, blobs: MatrixBlobs): NeighbourWrite[] {
	const t = db.table;
	return [
		["", `UPDATE ${t} SET mtime_ms = mtime_ms + 1 WHERE path = ?`, [UNDER[1]]],
		["_parts", `UPDATE ${t}_parts SET content = 'matrix' WHERE path = ? AND start_offset = 0`, [BULK[0]]],
		["_ids", `UPDATE ${t}_ids SET session_id = ? WHERE path = ?`, ["matrix", BULK[0]]],
		["_refs", `UPDATE ${t}_refs SET path = path WHERE path = ? AND sha256 = ?`, [BULK[0], blobs.shared]],
	].map(([table, sql, values]) => ({
		table: String(table),
		key: "a row of the directory",
		op: "update",
		what: `${table || "sessions"} a row of the directory: update`,
		sql: String(sql),
		values: values as unknown[],
	}));
}

/**
 * The writes of {@link neighbourWrites} that insert at a key, or move an id row's session id to a key of the session
 * id index, which the same write of another of `phases` inserts at or moves to too: in a later phase it would take
 * back the entry an earlier one marked deleted, if InnoDB has not purged it, without the insert lock of its gap. An
 * "insert again" puts back a row that was there, at its own key.
 */
function reusedKeys(phases: readonly (readonly NeighbourWrite[])[]): string[] {
	const keyOf = ({ table, op, values }: NeighbourWrite): string | undefined => {
		if (op === "insert") return JSON.stringify(values.slice(0, table === "_refs" ? 2 : 1));
		return table === "_ids" && op === "update" ? JSON.stringify(values.slice(0, 2)) : undefined;
	};
	const seen = new Map<string, Set<string>>();
	const reused = new Set<string>();
	for (const writes of phases) {
		for (const write of writes) {
			const key = keyOf(write);
			if (key === undefined) continue;
			const keys = seen.get(write.what) ?? new Set<string>();
			if (keys.has(key)) reused.add(write.what);
			seen.set(write.what, keys.add(key));
		}
	}
	return [...reused].sort();
}

/**
 * Whether `write` waits by design (see the comment above these rows) while a directory delete is held, or its orphan
 * check: in both, the rows of the delete's blobs, which each locks exclusive (the delete before it takes their
 * references, the check with no read before); in the delete, a row of the directory, and at REPEATABLE READ the lock of
 * its key range in the session and parts tables (with the gap before its first row, and on MariaDB with
 * `<dir>0.jsonl`'s row). The check takes no other lock: it locks only blob rows that are there, by their keys, one per
 * statement (no gap), reads the references without a lock, and here deletes no row (each blob keeps a reference). At a
 * new key a write only inserts there: the update and the delete that follow an insert that waited find no row, and a
 * read of a missing key locks a gap, which no gap lock refuses. Each such write, run again with a lock wait to spare,
 * must commit once the delete commits (no deadlock, no lock wait timeout, the rows it changed before the delete), and
 * wait no longer after the release than the delete's own time.
 */
function heldByDesign(
	{ table, key, op }: NeighbourWrite,
	phase: "delete" | "check",
	isolation: string,
	server: string,
): boolean {
	if (table === "_blobs") return op === "share lock" && key !== "another blob";
	if (phase === "check") return false;
	if (key === "a row of the directory") return true;
	if (isolation !== "REPEATABLE READ" || !["", "_parts"].includes(table)) return false;
	if (["sibling row", "sibling directory row"].includes(key)) return true;
	if (["gap below", "sibling gap", "gap above"].includes(key)) return op === "insert";
	return key === "<dir>0.jsonl" && server === "mariadb";
}

/**
 * Each of `writes` on `writer`, one at a time: "committed", "waits" (its lock wait ran out), or its error; into `rows`,
 * the rows each committed write changed or read.
 */
async function runWrites(
	writer: ReservedSQL,
	writes: readonly NeighbourWrite[],
	rows: Record<string, number> = {},
): Promise<Record<string, string>> {
	const outcomes: Record<string, string> = {};
	for (const { what, sql, values } of writes) {
		outcomes[what] = await writer.unsafe(sql, values).then(
			result => {
				rows[what] = (result as { count?: number }).count ?? (result as unknown[]).length;
				return "committed";
			},
			error => (LOCK_REFUSED.test(String(error)) ? "waits" : String(error).slice(0, 160)),
		);
	}
	return outcomes;
}

/**
 * A connection's lock wait on the server after a held transaction ended, bounded at both of its ends (see
 * {@link lockWaitAfter}). The writes of one connection run one at a time and share this.
 */
interface WaitBounds {
	/**
	 * At least this long: the time the server's samples list the connection in `LOCK WAIT` after the release, or
	 * `undefined` where the watcher saw no sample without the held transaction, so it cannot say.
	 */
	atLeastMs: number | undefined;
	/**
	 * At most this long: the server's clock from the last sample that lists the held transaction to a sample taken
	 * after the connection's last write ended, less each stretch between two samples in which the server's row lock
	 * wait counters show no wait, or `undefined` where either reading is missing.
	 */
	atMostMs: number | undefined;
	/** Whether the server saw this connection in `LOCK WAIT` before the held transaction ended. */
	sawLockWait: boolean;
}

/** A write that waited out a held delete: its outcome, its rows, its times, and the lock wait the server measured. */
interface WaitedOut extends WaitBounds {
	what: string;
	outcome: string;
	rows: number;
	/** Whether it is its key's first write, and whether it waits by design: such a write waits until the release. */
	first: boolean;
	held: boolean;
	waitedMs: number;
	afterReleaseMs: number;
}

/** A connection's transaction in one sample: its id, its state, and in `LOCK WAIT` the wait (see {@link lockWaitAfter}). */
interface TrxState {
	trx: string;
	state: string;
	wait: string | undefined;
	/** In `LOCK WAIT`, `trx_wait_started` in milliseconds since the epoch: the second the wait began in. */
	waitStartedMs: number | undefined;
}

/**
 * One sample of the server's transactions: the server's clock, each connection's transaction, and the server's row
 * lock wait counters, every connection's, or `undefined` where the server did not give one.
 */
interface TrxSample {
	/** The server's clock as the sample's statement began (`NOW(3)` gives the statement's start). */
	atMs: number;
	/**
	 * The server's clock read by a statement sent once the sample's statement had returned. The server took every
	 * reading of the sample between `atMs` and this: a statement can read its tables and counters well after it began.
	 */
	untilMs: number;
	states: Map<number, TrxState>;
	/** `Innodb_row_lock_waits`: the row lock waits the server has begun so far. */
	lockWaits: number | undefined;
	/** `Innodb_row_lock_current_waits`: the row lock waits in progress as the sample was read. */
	lockWaitsNow: number | undefined;
}

/** The held transaction a release is measured by: the connection it runs on and the transaction's own id. */
interface HeldTransaction {
	id: number;
	trx: string;
}

/** A watcher of the server's transactions (see {@link watchTransactions}). */
interface TrxWatch {
	/** The samples taken so far: the first sample at or after a mark is where a release is looked for. */
	mark(): number;
	/** The samples taken so far. */
	samples(): readonly TrxSample[];
	/** One more sample, read after this call. */
	sample(): Promise<TrxSample>;
	stop(): Promise<TrxSample[]>;
}

/** The writes {@link startWaiting} started: `mark()` as the test lets the hold go, then `settle` for their outcomes. */
interface Waiting {
	mark(): void;
	settle(releasedAt: number, holder: HeldTransaction | undefined): Promise<WaitedOut[]>;
}

/** The transaction `gate` holds, as `watch` lists it: its connection and its id, or `undefined` where it is not listed. */
async function heldTransaction(watch: TrxWatch, gate: HeldClient): Promise<HeldTransaction | undefined> {
	const id = gate.heldConnection();
	if (id === undefined) return undefined;
	const trx = (await watch.sample()).states.get(id)?.trx;
	return trx === undefined ? undefined : { id, trx };
}

/**
 * InnoDB refreshes its copy of the transaction list for `information_schema.innodb_trx` only when no read of it came
 * in the last 100 ms (`cache_min_idle_time` in `trx0i_s.cc`, MySQL 8.4): a watcher that read it every 20 ms would
 * read one copy for ever. So each read waits this long after the one before it ended.
 */
const TRX_SAMPLE_GAP_MS = 150;

/**
 * Samples `information_schema.innodb_trx` on `on`, a connection of its own, every {@link TRX_SAMPLE_GAP_MS}, with the
 * server's clock read in the same statement. Every sample is the server's own account of what each connection's
 * transaction is doing, so a stall of this process only leaves gaps between samples: it cannot make a connection
 * look as though it waited. The matrix's bound and the rows after it are measured from these samples, not from
 * elapsed time here: elapsed time less this process's stalls read 198 ms for a lock wait the server listed for
 * 1,802 ms, because the write's time in the hold was taken off as the stall's.
 *
 * The same statement reads the server's row lock wait counters (see {@link TrxSample}): from
 * `performance_schema.global_status` on MySQL, and from `information_schema.GLOBAL_STATUS` on MariaDB, whose
 * Performance Schema is off by default and then lists no status. A second statement reads the server's clock once
 * the first has returned, so each sample's readings lie between two readings of the clock.
 */
function watchTransactions(on: ReservedSQL, server: string): TrxWatch {
	const samples: TrxSample[] = [];
	const status = server === "mariadb" ? "information_schema.GLOBAL_STATUS" : "performance_schema.global_status";
	const query =
		`SELECT ${DB_NOW.mysql} AS now_ms, t.trx_mysql_thread_id AS thread, t.trx_id AS trx, t.trx_state AS state, ` +
		`t.trx_requested_lock_id AS lock_id, CAST(t.trx_wait_started AS CHAR) AS wait_started, ` +
		`UNIX_TIMESTAMP(t.trx_wait_started) * 1000 AS wait_started_ms, ` +
		`(SELECT VARIABLE_VALUE FROM ${status} WHERE VARIABLE_NAME = 'Innodb_row_lock_waits') AS lock_waits, ` +
		`(SELECT VARIABLE_VALUE FROM ${status} WHERE VARIABLE_NAME = 'Innodb_row_lock_current_waits') AS lock_waits_now ` +
		`FROM (SELECT 1 AS one) AS clock LEFT JOIN information_schema.innodb_trx AS t ON 1 = 1`;
	const clock = `SELECT ${DB_NOW.mysql} AS now_ms`;
	let lastEnded = 0;
	let chain: Promise<unknown> = Promise.resolve();
	const read = async (): Promise<TrxSample> => {
		const rest = lastEnded + TRX_SAMPLE_GAP_MS - performance.now();
		if (rest > 0) await Bun.sleep(rest);
		try {
			const rows = (await on.unsafe(query)) as Array<Record<string, unknown>>;
			const states = new Map<number, TrxState>();
			for (const row of rows) {
				if (row.thread === null || row.thread === undefined) continue;
				states.set(Number(row.thread), {
					trx: String(row.trx),
					state: String(row.state),
					wait: row.state === "LOCK WAIT" ? `${row.trx} ${row.lock_id} ${row.wait_started}` : undefined,
					waitStartedMs: row.state === "LOCK WAIT" ? Number(row.wait_started_ms) : undefined,
				});
			}
			const [until] = (await on.unsafe(clock)) as Array<Record<string, unknown>>;
			const first = rows[0];
			const sample = {
				atMs: Number(first?.now_ms),
				untilMs: Number(until?.now_ms),
				states,
				lockWaits:
					first?.lock_waits === null || first?.lock_waits === undefined ? undefined : Number(first.lock_waits),
				lockWaitsNow:
					first?.lock_waits_now === null || first?.lock_waits_now === undefined
						? undefined
						: Number(first.lock_waits_now),
			};
			samples.push(sample);
			return sample;
		} finally {
			lastEnded = performance.now();
		}
	};
	// One read at a time on the connection, in the order they were asked for.
	const take = (): Promise<TrxSample> => {
		const next = chain.then(read, read);
		chain = next.catch(() => undefined);
		return next;
	};
	let polling = true;
	const loop = (async () => {
		while (polling) await take().catch(() => undefined);
	})();
	return {
		mark: () => samples.length,
		samples: () => samples,
		sample: take,
		async stop() {
			polling = false;
			await loop;
			return samples;
		},
	};
}

/**
 * The lock wait connection `id` was in after `holder`'s transaction ended, bounded at its two ends by the server's
 * clock, and whether the server saw that connection in `LOCK WAIT` before it ended. `end` is the index in `samples`
 * of a sample taken after the connection's last write ended.
 *
 * The release is the first sample at or after `mark` (taken as the test lets the hold go) that lists no transaction
 * of `holder`'s id: a transaction the store then runs on the same connection has another id, so it does not hide the
 * release. The sample before it still lists the held transaction, so the hold ended between the two.
 *
 * At most: the server's clock from that last sample of the held transaction to the sample at `end`, each taken at
 * its statement's start (`atMs`), less what the server's row lock wait counters clear. A stretch between two
 * samples is clear when no wait was in progress at either (`Innodb_row_lock_current_waits` 0 at both) and none
 * began between them (`Innodb_row_lock_waits` the same at both). Both count every connection's waits; on MySQL
 * 8.4.13 and MariaDB 11.8.10 both go up as a wait begins (400 ms into a wait each was one higher), and with the
 * check at both ends a stretch holds no wait whether the total went up at a wait's start or at its end. A statement
 * reads the counters somewhere between its start and the clock read after it (`untilMs`), so of a clear stretch only
 * the part from the first sample's `untilMs` to the second's `atMs` lies between the two readings for certain, and
 * only that part is taken off. Every moment the connection could have waited after the release lies in the span,
 * and a part taken off holds none of it; the rest counts whole, whoever waited in it. So the bound is never above
 * the span, and what the write ran after its lock was granted, with this process's read of its end, counts only
 * where some connection waited then or a sample was being read. A stall of this process only widens the bound:
 * without a sample, the stretch it split is clear only where both of its parts were. A counter or clock reading the
 * server did not give clears nothing. A connection whose writes had all ended while the hold was still listed
 * waited 0.
 *
 * At least: the time the samples up to `end` list the connection in a wait after the release. A wait is one lock
 * request: the transaction, the lock it asks for and the second the server says it started waiting
 * (`trx_wait_started`, a DATETIME). Each wait counts from its start to its last sample's `atMs`, by the server's
 * clock, and only from the release sample's `untilMs` on, the latest the hold can have ended. Its start is taken as
 * its first sample's `untilMs` or the end of the second it started in, whichever is earlier: both are at or after the
 * true start, so a stall of this process over the start of a wait hides less than a second of it. The waits of one
 * connection add up, and the time between two of them is no wait.
 *
 * A wait the samples never list, or list only in part, lies between the two: a sampler stalled from the release
 * until the write ended counts 0 at least and, where a wait was in progress or began in the stall, the whole stretch
 * at most, which {@link waitWithin} reports as UNKNOWN, never as a wait of 0. Where no sample lacks the held
 * transaction, or `end` names no sample, the bound it needs is `undefined`: the watcher cannot say.
 */
function lockWaitAfter(
	samples: readonly TrxSample[],
	mark: number,
	holder: HeldTransaction | undefined,
	id: number,
	end: number | undefined,
): WaitBounds {
	if (!holder) return { atLeastMs: undefined, atMostMs: undefined, sawLockWait: false };
	const after = samples.findIndex(
		(sample, index) => index >= mark && sample.states.get(holder.id)?.trx !== holder.trx,
	);
	const sawLockWait = samples.slice(0, after < 0 ? samples.length : after).some(sample => sample.states.get(id)?.wait);
	const release = samples[after];
	if (!release) return { atLeastMs: undefined, atMostMs: undefined, sawLockWait };
	const spans = new Map<string, { from: number; to: number }>();
	for (const sample of end === undefined ? samples : samples.slice(0, end + 1)) {
		const state = sample.states.get(id);
		if (!state?.wait) continue;
		const span = spans.get(state.wait);
		if (span) {
			span.to = sample.atMs;
			continue;
		}
		// The end of the second the server says the wait began in; a value off by more than a minute (another time
		// zone) is not used.
		const second = (state.waitStartedMs ?? Number.NaN) + 1000;
		const from = second <= sample.untilMs && second > sample.untilMs - 60_000 ? second : sample.untilMs;
		spans.set(state.wait, { from, to: sample.atMs });
	}
	let total = 0;
	for (const { from, to } of spans.values()) total += Math.max(0, to - Math.max(from, release.untilMs));
	return { atLeastMs: Math.round(total), atMostMs: waitCeiling(samples, after, holder, end), sawLockWait };
}

/**
 * {@link lockWaitAfter}'s upper bound: the server's clock from the last sample of the hold to the sample at `end`,
 * less the parts of the stretches between samples that the server's row lock wait counters clear.
 */
function waitCeiling(
	samples: readonly TrxSample[],
	after: number,
	holder: HeldTransaction,
	end: number | undefined,
): number | undefined {
	const ended = end === undefined ? undefined : samples[end];
	if (end === undefined || !ended) return undefined;
	const holds = (sample: TrxSample | undefined) => sample?.states.get(holder.id)?.trx === holder.trx;
	// Every write had ended while the hold was still listed: nothing of the connection's ran after the release.
	if (end < after) return holds(ended) ? 0 : undefined;
	const lastHeld = samples[after - 1];
	if (!lastHeld || !holds(lastHeld)) return undefined;
	let ceiling = 0;
	for (let index = after; index <= end; index++) {
		const [from, to] = [samples[index - 1], samples[index]];
		if (!from || !to) return undefined;
		const cleared =
			from.lockWaitsNow === 0 &&
			to.lockWaitsNow === 0 &&
			from.lockWaits !== undefined &&
			from.lockWaits === to.lockWaits &&
			from.untilMs >= from.atMs;
		// A clear stretch counts only the first sample's own read: the counters may have been read at its end.
		ceiling += cleared ? Math.min(from.untilMs, to.atMs) - from.atMs : to.atMs - from.atMs;
	}
	return Math.max(0, Math.round(ceiling));
}

/**
 * `wait` against a bound of `boundMs`: the bound that decides it, its lower one where that alone exceeds `boundMs`
 * (out of line) or its upper one where that is within it (in line); otherwise `undefined`, UNKNOWN, since the
 * samples between the wait's two ends leave open whether the bound held, as when none was taken inside the wait.
 * A caller fails UNKNOWN as it fails out of line.
 */
function waitWithin(wait: WaitBounds, boundMs: number): number | undefined {
	const { atLeastMs, atMostMs } = wait;
	if (atLeastMs !== undefined && atLeastMs > boundMs) return atLeastMs;
	if (atLeastMs !== undefined && atMostMs !== undefined && atMostMs <= boundMs) return atMostMs;
	return undefined;
}

/**
 * The writes of each key in `writes` that has a write `held` by design, in their order, each key's on a connection of
 * its own with a 50 s lock wait, started while the delete is held; their first writes have 500 ms to reach their lock
 * waits before this returns. Once the caller lets the delete go, after `mark()`, `settle(releasedAt, holder)` gives
 * each write's outcome with the lock wait `watch` measured after `holder`'s transaction ended.
 */
async function startWaiting(
	db: LeaseDb,
	writes: readonly NeighbourWrite[],
	held: (write: NeighbourWrite) => boolean,
	watch: TrxWatch,
): Promise<Waiting> {
	const keys = new Set(writes.filter(held).map(({ table, key }) => `${table} ${key}`));
	const groups = [...keys].map(id => writes.filter(({ table, key }) => `${table} ${key}` === id));
	const sides = await Promise.all(groups.map(async group => ({ group, side: await sideConnection(db, false) })));
	const runs = sides.map(async ({ group, side }) => {
		await side.connection.unsafe("SET SESSION innodb_lock_wait_timeout = 50");
		const done: Array<Omit<WaitedOut, keyof WaitBounds | "afterReleaseMs"> & { endedAt: number }> = [];
		for (const write of group) {
			const startedAt = performance.now();
			const [outcome, rows] = await side.connection.unsafe(write.sql, write.values).then(
				result => ["committed", (result as { count?: number }).count ?? (result as unknown[]).length] as const,
				error => [String(error).slice(0, 160), -1] as const,
			);
			const endedAt = performance.now();
			const first = done.length === 0;
			done.push({
				what: write.what,
				outcome,
				rows,
				first,
				held: held(write),
				waitedMs: Math.round(endedAt - startedAt),
				endedAt,
			});
		}
		return { id: side.id, done };
	});
	let marked: number | undefined;
	await Bun.sleep(500);
	return {
		mark() {
			marked ??= watch.mark();
		},
		async settle(releasedAt, holder) {
			try {
				const ended = await Promise.all(runs);
				// The server's clock once every connection's writes have ended: the far end of each one's wait (see
				// lockWaitAfter). One sample for all of them: the watcher takes its samples one at a time, an idle gap
				// apart, so a sample asked for by each connection came that gap later than the one before it, and
				// widened the far end of every wait by the gaps of the connections ahead of it in the queue.
				const far = await watch.sample().catch(() => undefined);
				const samples = watch.samples();
				const end = far ? samples.lastIndexOf(far) : undefined;
				return ended.flatMap(({ id, done }) => {
					const measured = lockWaitAfter(samples, marked ?? samples.length, holder, id, end);
					return done.map(({ endedAt, ...write }) => ({
						...write,
						afterReleaseMs: Math.round(endedAt - releasedAt),
						...measured,
					}));
				});
			} finally {
				await Promise.all(sides.map(({ side }) => side.end()));
			}
		},
	};
}

for (const [isolation, hold] of [
	["READ COMMITTED", false],
	["READ COMMITTED", true],
	["REPEATABLE READ", false],
	["REPEATABLE READ", true],
] as const) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a held directory delete lets other sessions write next to its directory and its blobs, on mysql at ${isolation}${hold ? ", purge held off" : ""}`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "", { isolation });
			await expectIsolation(db, isolation);
			let held: HeldClient | undefined;
			// The delete's transaction (its lock of the directory's rows), then its orphan check's (its lock of the
			// delete's blob rows).
			const holds = new RegExp(`${LOCK_UNDER.source}|^SELECT sha256 FROM \\S*_blobs WHERE .* FOR UPDATE$`);
			const store = await db.open({
				claims: false,
				wrap: client => {
					held = heldBeforeCommit(client, holds, [], undefined, true);
					return held.client;
				},
			});
			const gate = held;
			if (!gate) throw new Error("the deleting store's client was not held");
			const outside = await fillDirectory(db, store);
			const blobs = await matrixBlobs(db, store);
			// The smallest path outside the directory: the shared blob's first remaining reference after the delete.
			const firstRef = outside[0] ?? "";
			const there = [...NEXT_TO.map(({ path }) => path), FAR[0] ?? ""];
			const list = there.map((_, index) => `@${index + 1}`).join(", ");
			const saved = new Map<string, Record<string, unknown>>();
			for (const table of ["", "_ids"]) {
				for (const row of await db.sql(`SELECT * FROM ${db.table}${table} WHERE path IN (${list})`, there))
					saved.set(`${table} ${row.path}`, row);
			}
			for (const row of await db.sql(
				`SELECT * FROM ${db.table}_parts WHERE start_offset = 0 AND path IN (${list})`,
				there,
			))
				saved.set(`_parts ${row.path}`, row);
			// Each phase's writes: the same writes, the new keys its own.
			const writesOf = (phase: number) => [
				...neighbourWrites(db, saved, blobs, firstRef, phase),
				...directoryWrites(db, blobs),
			];
			const writes = writesOf(1);
			// No write takes back an entry an earlier phase marked deleted.
			const phases = [1, 2, 3, 4].map(phase => neighbourWrites(db, saved, blobs, firstRef, phase));
			expect(reusedKeys(phases)).toEqual([]);
			const committed = Object.fromEntries(writes.map(({ what }) => [what, "committed"]));
			const expected = (phase: "delete" | "check") =>
				Object.fromEntries(
					writes.map(write => [
						write.what,
						heldByDesign(write, phase, isolation, db.server) ? "waits" : "committed",
					]),
				);
			// A second store, whose write names the blob only the directory named while the delete is held. Its land
			// finds the row there and adds none.
			const naming = await db.open({ claims: false });
			naming.blobTier.store(blobs.alone, blobs.aloneImage, "image/png");
			await naming.drain();
			// The delete's blobs an hour old, past the store's grace, so its orphan check reads their references:
			// the stamp the directory's own blob keeps unless a delete takes its row and a write lands it again.
			const agedMs = Date.now() - 3_600_000;
			await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1 WHERE sha256 IN (@2, @3)`, [
				agedMs,
				blobs.shared,
				blobs.alone,
			]);
			const stamps = await db.sql(`SELECT created_ms FROM ${db.table}_blobs WHERE sha256 IN (@1, @2)`, [
				blobs.shared,
				blobs.alone,
			]);
			expect(stamps.map(row => Number(row.created_ms))).toEqual([agedMs, agedMs]);
			const aloneCreated = agedMs;
			const writer = await sideConnection(db, false);
			// The server's own account of every transaction, for the wait bound (see watchTransactions).
			const watcher = await sideConnection(db);
			const watch = watchTransactions(watcher.connection, db.server);
			let deleteHolder: HeldTransaction | undefined;
			let checkHolder: HeldTransaction | undefined;
			// With `hold`, purge held off from before the first phase to before the last: a snapshot of another
			// connection's, which InnoDB keeps every version and entry for that a later commit changed or marked
			// deleted. It reads a row of the directory first, and again before the last phase, after the delete took it.
			const blocker = hold ? await sideConnection(db, false) : undefined;
			const view: number[][] = [];
			const readView = async (side: ReservedSQL) =>
				(
					(await side.unsafe(`SELECT mtime_ms FROM ${db.table} WHERE path = ?`, [UNDER[1]])) as Array<
						Record<string, unknown>
					>
				).map(row => Number(row.mtime_ms));
			try {
				await writer.connection.unsafe("SET SESSION innodb_lock_wait_timeout = 1");
				if (blocker) {
					await blocker.connection.unsafe("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
					await blocker.connection.unsafe("START TRANSACTION WITH CONSISTENT SNAPSHOT");
					view.push(await readView(blocker.connection));
				}
				const beforeRows: Record<string, number> = {};
				const before = await runWrites(writer.connection, writesOf(1), beforeRows);
				let reached = "";
				let checkReached = "";
				let during: Record<string, string> = {};
				let duringCheck: Record<string, string> = {};
				let referencing = "not run";
				let namingAtBlob = false;
				let named: Promise<string> | undefined;
				let waiting: Waiting | undefined;
				let waitedOut: WaitedOut[] = [];
				let checkWaitedOut: WaitedOut[] = [];
				// The delete's own time, without the holds: from its start to the first hold, from the first release to
				// the second hold, and from the second release to its end.
				let heldAt = 0;
				let checkHeldAt = 0;
				let released = 0;
				let checkReleased = 0;
				let endedAt = 0;
				gate.close();
				const startedAt = performance.now();
				const deleting = store.deleteSessionWithArtifacts(FILE);
				const ended = () => {
					endedAt = performance.now();
				};
				deleting.then(ended, ended);
				try {
					reached = await Promise.race([
						gate.paused().then(() => {
							heldAt = performance.now();
							return "held";
						}),
						deleting.then(() => "finished"),
					]);
					if (reached === "held") {
						during = await runWrites(writer.connection, writesOf(2));
						// The serialisation on the blob's row: the write holds it shared, the delete exclusive.
						named = naming
							.writeText(
								NAMING,
								transcript("01a1f600-0000-7000-8000-0000000009ff", `blob:sha256:${blobs.alone}`),
							)
							.then(
								() => "committed",
								error => String(error).slice(0, 160),
							);
						referencing = await Promise.race([named, Bun.sleep(1500).then(() => "waits")]);
						// It waits at a blob row: the phase's writes are done, so it is the only one there.
						if (referencing === "waits") namingAtBlob = await blobLockWaiting(db);
						// Each write that waits by design waits again, with a lock wait to spare: it must commit once the
						// delete does.
						deleteHolder = await heldTransaction(watch, gate);
						waiting = await startWaiting(
							db,
							writesOf(2),
							write => heldByDesign(write, "delete", isolation, db.server),
							watch,
						);
					}
				} finally {
					// Let the delete commit, and hold its orphan check's transaction the same way.
					released = performance.now();
					waiting?.mark();
					gate.open();
					gate.close();
				}
				const checkHeld = Promise.race([
					gate.paused().then(() => {
						checkHeldAt = performance.now();
						return "held";
					}),
					deleting.then(() => "finished"),
				]);
				// The gate is closed again for the check: whatever fails from here, the finally below opens it.
				try {
					const settling = waiting;
					waiting = undefined;
					waitedOut = (await settling?.settle(released, deleteHolder)) ?? [];
					checkReached = await checkHeld;
					if (checkReached === "held") {
						duringCheck = await runWrites(writer.connection, writesOf(3));
						checkHolder = await heldTransaction(watch, gate);
						waiting = await startWaiting(
							db,
							writesOf(3),
							write => heldByDesign(write, "check", isolation, db.server),
							watch,
						);
					}
				} finally {
					checkReleased = performance.now();
					waiting?.mark();
					gate.open();
				}
				checkWaitedOut = (await waiting?.settle(checkReleased, checkHolder)) ?? [];
				await deleting;
				const ownMs = Math.round(heldAt - startedAt + (checkHeldAt - released) + (endedAt - checkReleased));
				// A write that waited out the delete: it committed, changed the rows it changed before the delete (a row of
				// the directory is gone), its key's first write was in LOCK WAIT on the server while the held transaction
				// was open, and its connection waited for locks after that transaction ended no longer than the delete's
				// own time plus a second, by the server's clock at both ends of the wait (see lockWaitAfter). A wait whose
				// two ends leave that open is UNKNOWN, and out of line too (see waitWithin).
				const bound = ownMs + 1000;
				const outOfLine = (outs: WaitedOut[]) =>
					outs.filter(out => {
						const waited = waitWithin(out, bound);
						return (
							out.outcome !== "committed" ||
							out.rows !== (out.what.includes("a row of the directory") ? 0 : beforeRows[out.what]) ||
							(out.first && out.held && !out.sawLockWait) ||
							waited === undefined ||
							waited > bound
						);
					});
				const namingOutcome = await named;
				await store.drain();
				await naming.drain();
				if (blocker) {
					view.push(await readView(blocker.connection));
					await blocker.connection.unsafe("ROLLBACK");
				}
				const after = await runWrites(writer.connection, writesOf(4));
				const [row] = await db.sql(`SELECT created_ms FROM ${db.table}_blobs WHERE sha256 = @1`, [blobs.alone]);
				const namingRefs = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [NAMING]);
				const differing = (outcomes: Record<string, string>, want: Record<string, string>) =>
					Object.entries(outcomes).filter(([what, outcome]) => want[what] !== outcome);
				console.log(
					"NEIGHBOUR_MATRIX",
					JSON.stringify({
						server: db.server,
						isolation,
						hold,
						view,
						reached,
						checkReached,
						referencing,
						namingAtBlob,
						namingOutcome,
						writes: writes.length,
						waited: Object.entries(during).filter(([, outcome]) => outcome !== "committed"),
						unexpected: differing(during, expected("delete")),
						checkWaited: Object.entries(duringCheck).filter(([, outcome]) => outcome !== "committed"),
						checkUnexpected: differing(duringCheck, expected("check")),
						before: differing(before, committed),
						after: differing(after, committed),
						ownMs,
						holders: { delete: deleteHolder, check: checkHolder },
						samples: watch.mark(),
						waitedOut,
						checkWaitedOut,
					}),
				);
				expect(reached).toBe("held");
				// The snapshot still read the row of the directory as it was before the first phase, which a phase 1
				// write had changed and the delete has taken: purge was held off throughout.
				if (blocker) {
					expect(view).toHaveLength(2);
					expect(view[0]).toHaveLength(1);
					expect(view[1]).toEqual(view[0]);
				}
				expect(before).toEqual(committed);
				expect(during).toEqual(expected("delete"));
				expect(checkReached).toBe("held");
				expect(duringCheck).toEqual(expected("check"));
				expect(after).toEqual(committed);
				expect(waitedOut.filter(({ held }) => held).length).toBe(
					writes.filter(write => heldByDesign(write, "delete", isolation, db.server)).length,
				);
				expect(checkWaitedOut.filter(({ held }) => held).length).toBe(
					writes.filter(write => heldByDesign(write, "check", isolation, db.server)).length,
				);
				expect(outOfLine(waitedOut)).toEqual([]);
				expect(outOfLine(checkWaitedOut)).toEqual([]);
				// The write naming the directory's own blob waited for the delete at the blob's row, then committed its
				// reference, which the orphan check read and kept the row for: the row the delete kept, with its stamp,
				// not one a write landed again.
				expect({ referencing, namingAtBlob, namingOutcome }).toEqual({
					referencing: "waits",
					namingAtBlob: true,
					namingOutcome: "committed",
				});
				expect(Number(row?.created_ms)).toBe(aloneCreated);
				expect(namingRefs.map(ref => String(ref.sha256))).toEqual([blobs.alone]);
				expect((await db.paths()).sort()).toEqual([...outside, NAMING].sort());
			} finally {
				// A phase that failed may have left the gate closed: the held transaction must end before the clients do.
				gate.open();
				await watch.stop();
				await watcher.end();
				await blocker?.end();
				await writer.end();
			}
		},
		240_000,
	);
}

/** Busy for `ms`: this process runs nothing else meanwhile, as in a stall. */
function stallFor(ms: number): void {
	const until = performance.now() + ms;
	while (performance.now() < until) {
		// Nothing: no timer, no I/O callback and no sample runs.
	}
}

/** Waits until a sample `watch` takes from now on meets `test`, for at most `ms`; answers whether one did. */
async function sampledUntil(watch: TrxWatch, test: (sample: TrxSample) => boolean, ms = 5000): Promise<boolean> {
	const from = watch.mark();
	const deadline = performance.now() + ms;
	while (performance.now() < deadline) {
		if (watch.samples().slice(from).some(test)) return true;
		await Bun.sleep(20);
	}
	return false;
}

// The wait bound's instrument (see watchTransactions, lockWaitAfter and waitWithin), in the legs the reviews gave it.
// A held transaction, as the delete is, holds one row, and a write waits for it; the test lets it go:
// - lock only: the write then waits 1.8 s for a second row another transaction holds, while this process sleeps:
//   out of line. The same trace with the samples between the release and the write's end left out, a sampler
//   stalled throughout (the second review's trace): UNKNOWN. The instrument this replaces read that as a wait of 0.
// - stall only: no second hold, and this process stalls 1.8 s once the write's end is read: in line, since the
//   stall comes after the wait's far end.
// - stall over the write's end: no second hold, and this process stalls 1.8 s right after the release, so no
//   sample shows whether the write waited after it: UNKNOWN.
// - lock during stall: as lock only, but this process stalls through the 1.8 s once the server lists the second
//   wait: out of line. The instrument before took the stall off the wait, and passed a 1,802 ms lock wait.
// - lock that starts in a stall: after the release, another write waits about 3 s for the second row, and this
//   process stalls 2.5 s from 50 ms after it sends that write, so the watcher first sees the wait 2.5 s in: out of
//   line, since the second the server dates the wait to bounds what a stall over its start hides. Measured from
//   the first sample alone, the wait reads about 0.5 s.
// - run after the wait: no second hold, and the write, an update of the held row alone, runs on 2 s on the server
//   once its lock is granted (a sleep in its SET, which the server evaluates once it holds the row's lock): in line,
//   since the server's lock wait counters show no wait while it runs. The span to the write's end read it UNKNOWN;
//   so it read, in the stall only leg, a loaded run's write that ended 1.1 s after it was sent with no lock wait
//   listed after the release.
// In each the first write was in LOCK WAIT on the server before the release.
const WAIT_VERDICTS = {
	"lock only": "out of line",
	"stall only": "in line",
	"stall over the write's end": "UNKNOWN",
	"lock during stall": "out of line",
	"lock that starts in a stall": "out of line",
	"run after the wait": "in line",
} as const;

/** `wait` against the legs' bound of 1 s (see {@link waitWithin}). */
function waitVerdict(wait: WaitBounds): "in line" | "out of line" | "UNKNOWN" {
	const waited = waitWithin(wait, 1000);
	return waited === undefined ? "UNKNOWN" : waited > 1000 ? "out of line" : "in line";
}

/** The longest stretch, by the server's clock, between two of `samples` in a row. */
function longestGapMs(samples: readonly TrxSample[]): number {
	let longest = 0;
	for (let index = 1; index < samples.length; index++) {
		longest = Math.max(longest, (samples[index]?.atMs ?? 0) - (samples[index - 1]?.atMs ?? 0));
	}
	return longest;
}

for (const leg of Object.keys(WAIT_VERDICTS) as Array<keyof typeof WAIT_VERDICTS>) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`the matrix's wait bound measures a write's lock wait from the server (${leg}), on mysql`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
			const [low, high] = [Buffer.alloc(16, 1), Buffer.alloc(16, 2)]
				.map(bytes => ({ bytes, key: new Bun.SHA256().update(bytes).digest("hex") }))
				.sort((a, b) => (a.key < b.key ? -1 : 1)) as [
				{ bytes: Buffer; key: string },
				{ bytes: Buffer; key: string },
			];
			// A store of its own makes the tables and lands the rows the writes below take.
			const store = await db.open({ claims: false });
			for (const { key, bytes } of [low, high]) store.blobTier.store(key, bytes, "image/png");
			await store.drain();
			const held = await sideConnection(db, false);
			const later = await sideConnection(db, false);
			const waiter = await sideConnection(db, false);
			const second = await sideConnection(db, false);
			const watcher = await sideConnection(db);
			const watch = watchTransactions(watcher.connection, db.server);
			const lock = `SELECT sha256 FROM ${db.table}_blobs WHERE sha256 = ? FOR UPDATE`;
			const update = `UPDATE ${db.table}_blobs SET created_ms = created_ms + 1 WHERE sha256 IN (?, ?)`;
			// The server evaluates the SET of a row once it holds the row's lock, so the write sleeps after its wait.
			const runsOn = `UPDATE ${db.table}_blobs SET created_ms = created_ms + 1 + 0 * SLEEP(2) WHERE sha256 = ?`;
			const waits = (id: number) => (sample: TrxSample) => sample.states.get(id)?.wait !== undefined;
			try {
				for (const side of [waiter, second])
					await side.connection.unsafe("SET SESSION innodb_lock_wait_timeout = 50");
				await held.connection.unsafe("START TRANSACTION");
				await held.connection.unsafe(lock, [low.key]);
				const holder = { id: held.id, trx: (await watch.sample()).states.get(held.id)?.trx ?? "" };
				expect(holder.trx).not.toBe("");
				const after = leg === "lock only" || leg === "lock during stall";
				if (after) {
					await later.connection.unsafe("START TRANSACTION");
					await later.connection.unsafe(lock, [high.key]);
				}
				const startedAt = performance.now();
				// Bun sends a query only once it is awaited, executed or given a `.then()`: this sends it now.
				const writing = (
					leg === "run after the wait"
						? waiter.connection.unsafe(runsOn, [low.key])
						: waiter.connection.unsafe(update, [low.key, high.key])
				).then(result => result);
				// The premise: the write waits for the held transaction, and the server lists it so.
				expect(await sampledUntil(watch, waits(waiter.id))).toBe(true);
				const firstWait = watch
					.samples()
					.map(sample => sample.states.get(waiter.id)?.wait)
					.filter(wait => wait !== undefined)
					.pop();
				const mark = watch.mark();
				await held.connection.unsafe("COMMIT");
				let measured = waiter.id;
				let secondWriting: Promise<unknown> | undefined;
				if (leg === "stall over the write's end") stallFor(1800);
				else if (leg === "lock that starts in a stall") {
					await writing;
					// The release is sampled before the second write starts.
					expect(await sampledUntil(watch, sample => sample.states.get(held.id)?.trx !== holder.trx)).toBe(true);
					await later.connection.unsafe("START TRANSACTION");
					await later.connection.unsafe(lock, [high.key]);
					measured = second.id;
					// Sent right after a sample, and the stall begins 50 ms later: Bun writes the query to the socket on
					// the event loop, not in the call (sent and stalled at once, the server dated the wait 0.3 to 0.5 s
					// before the first sample listed it), and the watcher's next read waits out its 150 ms gap, which the
					// stall then holds up. So the stall hides the wait's start from the watcher: no read lists the wait
					// until the stall ends.
					await watch.sample();
					secondWriting = second.connection.unsafe(update, [high.key, high.key]).then(result => result);
					await Bun.sleep(50);
					stallFor(2500);
					await Bun.sleep(300);
				} else if (after) {
					// The write now waits for the second row: a wait of its own, which the server lists.
					expect(
						await sampledUntil(watch, sample => {
							const wait = sample.states.get(waiter.id)?.wait;
							return wait !== undefined && wait !== firstWait;
						}),
					).toBe(true);
					if (leg === "lock only") await Bun.sleep(1800);
					else stallFor(1800);
				}
				if (after || secondWriting) {
					// The watcher reads once more while the second row is still held, then that hold ends.
					await watch.sample();
					await later.connection.unsafe("COMMIT");
				}
				await writing;
				await secondWriting;
				const elapsedMs = Math.round(performance.now() - startedAt);
				// The sample after the writes ended: the end of the span the ceiling is taken over.
				const ended = await watch.sample();
				const end = watch.samples().lastIndexOf(ended);
				if (leg === "stall only") {
					stallFor(1800);
					await watch.sample();
				}
				const samples = await watch.stop();
				const first = lockWaitAfter(samples, mark, holder, waiter.id, end);
				const result = lockWaitAfter(samples, mark, holder, measured, end);
				const verdict = waitVerdict(result);
				// The release, and the samples from the last one of the hold to the one after the writes ended.
				const released = samples.findIndex(
					(sample, index) => index >= mark && sample.states.get(holder.id)?.trx !== holder.trx,
				);
				const window = samples.slice(released - 1, end + 1);
				// The second review's trace: the samples between the release and the write's end left out.
				const gapped = leg === "lock only" ? [...samples.slice(0, mark), ended] : undefined;
				const gappedResult = gapped ? lockWaitAfter(gapped, mark, holder, measured, gapped.length - 1) : undefined;
				// How long the measured wait had run, by the server's date of its start, when the watcher first listed
				// it: in "lock that starts in a stall", the stall hid that much of it.
				const seen = samples.find(sample => sample.states.get(measured)?.wait !== undefined);
				const state = seen?.states.get(measured);
				const unseenMs = seen && state?.waitStartedMs !== undefined ? seen.atMs - state.waitStartedMs : undefined;
				// Each sample from the last one of the hold to the write's end: the server's clock from that first sample,
				// the measured connection's state, the server's row lock waits begun so far and in progress, and how long
				// the sample took to read by the server's clock.
				const trace = window.map(
					sample =>
						`${sample.atMs - (window[0]?.atMs ?? 0)}:${sample.states.get(measured)?.state ?? "-"}:` +
						`${sample.lockWaits ?? "?"}/${sample.lockWaitsNow ?? "?"}:${sample.untilMs - sample.atMs}`,
				);
				// The write's run after its wait: a sample a second or more after the release lists it running.
				const releasedAtMs = samples[released]?.atMs ?? Number.POSITIVE_INFINITY;
				const ranOn = window.some(
					sample => sample.states.get(measured)?.state === "RUNNING" && sample.atMs - releasedAtMs >= 1000,
				);
				// Whether a sample after the release, up to the write's end, lists the write in a wait.
				const waitedAfter = samples
					.slice(released + 1, end + 1)
					.some(sample => sample.states.get(measured)?.wait !== undefined);
				console.log(
					"WAIT_BOUND",
					JSON.stringify({
						server: db.server,
						leg,
						samples: samples.length,
						released,
						end,
						longestGapInWaitMs: longestGapMs(window),
						elapsedMs,
						unseenMs,
						first,
						result,
						verdict,
						gappedResult,
						gappedVerdict: gappedResult ? waitVerdict(gappedResult) : undefined,
						ranOn,
						waitedAfter,
						trace,
					}),
				);
				expect(first.sawLockWait).toBe(true);
				// Both ends were read: a verdict of UNKNOWN below is the two bounds disagreeing, not a missing sample.
				expect(result.atLeastMs).toBeDefined();
				expect(result.atMostMs).toBeDefined();
				// The ceiling lies at or above every wait the samples list.
				expect(result.atMostMs ?? 0).toBeGreaterThanOrEqual(result.atLeastMs ?? 0);
				// The premises of the stalls: the one over the write's end left the watcher blind inside the wait, the
				// one after it outside, each for at least 1.5 s by the server's clock.
				if (leg === "stall over the write's end") expect(longestGapMs(window)).toBeGreaterThanOrEqual(1500);
				if (leg === "stall only") {
					expect(longestGapMs(window)).toBeLessThan(1000);
					expect(longestGapMs(samples.slice(end))).toBeGreaterThanOrEqual(1500);
				}
				// The premise of the stall over a wait's start: the watcher first listed the wait at least 2 s after the
				// second the server dates its start to.
				if (leg === "lock that starts in a stall") expect(unseenMs).toBeGreaterThanOrEqual(2000);
				// The premise of the run after the wait: the server lists the write running a second or more after the
				// release, and no sample after the release lists it waiting.
				if (leg === "run after the wait") {
					expect(ranOn).toBe(true);
					expect(waitedAfter).toBe(false);
				}
				expect(verdict).toBe(WAIT_VERDICTS[leg]);
				if (gappedResult) {
					expect(gappedResult.atLeastMs).toBe(0);
					expect(waitVerdict(gappedResult)).toBe("UNKNOWN");
				}
			} finally {
				await watch.stop();
				for (const side of [held, later, waiter, second, watcher]) await side.end();
			}
		},
		60_000,
	);
}

// The bounds on traces built here, with no server. Connection 1 holds the transaction that the write, connection 2,
// waits for; the first sample lists both, with the server's row lock waits begun and in progress at 1 and 1, and the
// release is the sample at 150 ms. Samples come every 150 ms, and each is read in no time, unless a case says
// otherwise. After the release:
// - runs on: the write runs for a second with no wait begun or in progress: [0, 150], in line.
// - nine hidden waits: the write is listed running, but a wait begins in each of the nine stretches from 150 to
//   1500 ms, where nine waits of 120 ms fit unlisted: each stretch counts, [0, 1500], UNKNOWN.
// - waits again: the write is listed waiting for a second lock at 300 and 450 ms: [150, 600], in line.
// - one wait sample fewer: the same without the sample at 450 ms, as a stall of this process leaves it: the ceiling
//   is not lower, [0, 600].
// - a wait at the end: the sample at `end`, 600 ms, lists a wait the server dates to the second that ended at 400 ms:
//   the stretch it began in counts, [200, 450], in line.
// - a wait after the end: the write's end is the sample at 300 ms, and later samples list it waiting: the floor ends
//   at the end, [0, 150].
// - another's wait: the write runs on while another connection waits from 300 to 450 ms: those stretches count,
//   [0, 600], in line.
// - a stall the counters clear: the sample after the release comes 1.8 s later, and no wait began: [0, 150].
// - a stall with a wait in it: the same, but a wait began in the stall: [0, 1950], UNKNOWN.
// - no counters: the server gave none after the release, so no stretch is cleared: [0, 300], in line.
// - a slow read: the sample at 300 ms read its counters as late as 1600 ms, the clock read after it, so a wait from 350
//   to 1550 ms could precede that reading: the read counts whole, [0, 1600], UNKNOWN.
it("the matrix's wait bound leaves out of its ceiling only the stretches the server's lock wait counters clear", () => {
	const holder: HeldTransaction = { id: 1, trx: "10" };
	const write = 2;
	const held: TrxState = { trx: holder.trx, state: "RUNNING", wait: undefined, waitStartedMs: undefined };
	const running: TrxState = { trx: "20", state: "RUNNING", wait: undefined, waitStartedMs: undefined };
	const waiting = (lock: string, waitStartedMs?: number): TrxState => ({
		trx: "20",
		state: "LOCK WAIT",
		wait: `20 ${lock} ${waitStartedMs ?? ""}`,
		waitStartedMs,
	});
	const sample = (
		atMs: number,
		state: TrxState | undefined,
		lockWaits: number | undefined,
		lockWaitsNow: number | undefined,
		untilMs = atMs,
	): TrxSample => {
		const states = new Map<number, TrxState>();
		if (atMs === 0) states.set(holder.id, held);
		if (state) states.set(write, state);
		return { atMs, untilMs, states, lockWaits, lockWaitsNow };
	};
	const start = sample(0, waiting("first"), 1, 1);
	const waitsAgain = [
		start,
		sample(150, running, 1, 0),
		sample(300, waiting("second"), 2, 1),
		sample(450, waiting("second"), 2, 1),
		sample(600, running, 2, 0),
		sample(750, undefined, 2, 0),
	];
	const cases = [
		{
			name: "runs on",
			trace: [start, ...[150, 300, 450, 600, 750, 900, 1050].map(atMs => sample(atMs, running, 1, 0))],
			end: undefined,
			atLeastMs: 0,
			atMostMs: 150,
			verdict: "in line",
		},
		{
			name: "nine hidden waits",
			trace: [
				start,
				sample(150, running, 1, 0),
				...[2, 3, 4, 5, 6, 7, 8, 9, 10].map(waits => sample(150 * waits, running, waits, 0)),
			],
			end: undefined,
			atLeastMs: 0,
			atMostMs: 1500,
			verdict: "UNKNOWN",
		},
		{ name: "waits again", trace: waitsAgain, end: undefined, atLeastMs: 150, atMostMs: 600, verdict: "in line" },
		{
			name: "one wait sample fewer",
			trace: waitsAgain.filter(({ atMs }) => atMs !== 450),
			end: undefined,
			atLeastMs: 0,
			atMostMs: 600,
			verdict: "in line",
		},
		{
			name: "a wait at the end",
			trace: [
				start,
				sample(150, running, 1, 0),
				sample(300, running, 1, 0),
				sample(600, waiting("third", -600), 2, 1),
			],
			end: undefined,
			atLeastMs: 200,
			atMostMs: 450,
			verdict: "in line",
		},
		{
			name: "a wait after the end",
			trace: [
				start,
				sample(150, running, 1, 0),
				sample(300, undefined, 1, 0),
				sample(450, waiting("later"), 2, 1),
				sample(600, waiting("later"), 2, 1),
			],
			end: 2,
			atLeastMs: 0,
			atMostMs: 150,
			verdict: "in line",
		},
		{
			name: "another's wait",
			trace: [
				start,
				sample(150, running, 1, 0),
				sample(300, running, 2, 1),
				sample(450, running, 2, 1),
				sample(600, running, 2, 0),
				sample(750, undefined, 2, 0),
			],
			end: undefined,
			atLeastMs: 0,
			atMostMs: 600,
			verdict: "in line",
		},
		{
			name: "a stall the counters clear",
			trace: [start, sample(150, running, 1, 0), sample(1950, undefined, 1, 0)],
			end: undefined,
			atLeastMs: 0,
			atMostMs: 150,
			verdict: "in line",
		},
		{
			name: "a stall with a wait in it",
			trace: [start, sample(150, running, 1, 0), sample(1950, undefined, 2, 0)],
			end: undefined,
			atLeastMs: 0,
			atMostMs: 1950,
			verdict: "UNKNOWN",
		},
		{
			name: "no counters",
			trace: [start, sample(150, running, undefined, undefined), sample(300, undefined, undefined, undefined)],
			end: undefined,
			atLeastMs: 0,
			atMostMs: 300,
			verdict: "in line",
		},
		{
			name: "a slow read",
			trace: [start, sample(150, running, 1, 0), sample(300, running, 2, 0, 1600), sample(1750, undefined, 2, 0)],
			end: undefined,
			atLeastMs: 0,
			atMostMs: 1600,
			verdict: "UNKNOWN",
		},
	];
	const measured = cases.map(({ name, trace, end }) => ({
		name,
		...lockWaitAfter(trace, 1, holder, write, end ?? trace.length - 1),
	}));
	expect(measured).toEqual(
		cases.map(({ name, atLeastMs, atMostMs }) => ({ name, atLeastMs, atMostMs, sawLockWait: true })),
	);
	expect(measured.map(bounds => [bounds.name, waitVerdict(bounds)])).toEqual(
		cases.map(({ name, verdict }) => [name, verdict]),
	);
});

// A sweep between a directory delete and its orphan check (#deleteOrphansAfter) takes a blob the delete left, so the
// check's lock of the blob's row, taken with no read before, finds no row. At REPEATABLE READ, once purge has removed
// the entry the sweep marked deleted, such a lock locks the gap where the row was, and an insert of an unrelated blob
// into that gap waited out its lock wait while the transaction that took it was open, on MySQL 8.4 and MariaDB 11.8;
// while the entry was still there, the insert committed. Here the sweep deletes the blob's row by SQL as the check's
// first transaction starts. Each transaction of the check, held after its last statement, must let an insert into that
// gap (at the hash right after the taken blob's) commit, with the entry there and with it gone (`purged`: the blob
// table is rebuilt after the sweep, which leaves no entry marked deleted, as purge does, at a time the row decides).
// The deleted session also names a second blob, an hour old, that nothing else names: the check must delete it, so a
// check that gives up at the lost row, and does not run again without it, fails on that blob. Controls: no sweep (the
// check locks the row, and keeps that blob, inside the store's grace), and READ COMMITTED (no gap).
for (const { isolation, sweep, purged } of [
	{ isolation: "REPEATABLE READ", sweep: false, purged: false },
	{ isolation: "READ COMMITTED", sweep: true, purged: false },
	{ isolation: "REPEATABLE READ", sweep: true, purged: false },
	{ isolation: "REPEATABLE READ", sweep: true, purged: true },
] as const) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a delete's orphan check takes no lock of the gap where a blob a sweep took was, on mysql at ${isolation} (sweep: ${sweep}, purged: ${purged})`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "", { isolation });
			await expectIsolation(db, isolation);
			const [image, orphanImage, freshImage] = [33, 35, 34].map(fill => Buffer.alloc(2048, fill)) as [
				Buffer,
				Buffer,
				Buffer,
			];
			const [hash, orphan] = [image, orphanImage].map(bytes => new Bun.SHA256().update(bytes).digest("hex")) as [
				string,
				string,
			];
			// The hash right after the swept blob's: no row sorts between the two.
			const fresh = hashNextTo(hash, 1n);
			const writer = await sideConnection(db, false);
			await writer.connection.unsafe("SET SESSION innodb_lock_wait_timeout = 1");
			const insertFresh = () =>
				writer.connection
					.unsafe(
						`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES (?, ?, ?, ?, ?) ` +
							"ON DUPLICATE KEY UPDATE sha256 = sha256",
						[fresh, freshImage, freshImage.byteLength, "image/png", Date.now()],
					)
					.then(
						() => "committed",
						error => (LOCK_REFUSED.test(String(error)) ? "waits" : String(error).slice(0, 160)),
					);
			// The sweep's work, by SQL: the blob's references (the delete took them all) and its row.
			const sweepBlob = async (): Promise<number> => {
				await writer.connection.unsafe(`DELETE FROM ${db.table}_refs WHERE sha256 = ?`, [hash]);
				const result = (await writer.connection.unsafe(`DELETE FROM ${db.table}_blobs WHERE sha256 = ?`, [
					hash,
				])) as { affectedRows?: number; count?: number };
				return result.affectedRows ?? result.count ?? Number.NaN;
			};
			let armed = false;
			let transactions = 0;
			let swept: number | undefined;
			// The rows each lock of the swept blob's row in the check found, and the insert at the end of each of its
			// transactions.
			const lockRows: number[] = [];
			const held: string[] = [];
			const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, executor => executor),
				async transaction(work) {
					// The check's transactions: the delete's own runs on a connection reserve() gave it, as every journal
					// write does on MySQL and MariaDB (r6 section 4), so it never comes here.
					if (!armed) return client.transaction(work);
					if (++transactions === 1) {
						if (sweep) swept = await sweepBlob();
						if (purged) await writer.connection.unsafe(`ALTER TABLE ${db.table}_blobs FORCE`);
					}
					return client.transaction(async transaction => {
						const result = await work({
							async unsafe(query, values) {
								const rows = await transaction.unsafe(query, values);
								if (/^SELECT sha256 FROM \S*_blobs WHERE .* FOR UPDATE$/.test(query) && values?.includes(hash))
									lockRows.push(
										(rows as Array<{ sha256?: unknown }>).filter(row => row.sha256 === hash).length,
									);
								return rows;
							},
						});
						held.push(await insertFresh());
						return result;
					});
				},
			});
			try {
				const deleter = await db.open({ claims: false, wrap });
				deleter.blobTier.store(hash, image, "image/png");
				deleter.blobTier.store(orphan, orphanImage, "image/png");
				await deleter.drain();
				await deleter.writeText(FILE, transcript(ID, `blob:sha256:${hash} blob:sha256:${orphan}`));
				await deleter.drain();
				// The second blob an hour old, past the store's grace: the check deletes it once nothing names it.
				await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1 WHERE sha256 = @2`, [
					Date.now() - 3_600_000,
					orphan,
				]);
				const refs = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1 ORDER BY sha256`, [FILE]);
				expect(refs.map(row => String(row.sha256))).toEqual([hash, orphan].sort());
				armed = true;
				await deleter.deleteSessionWithArtifacts(FILE);
				armed = false;
				const after = await insertFresh();
				const kept = await db.sql(`SELECT sha256 FROM ${db.table}_blobs WHERE sha256 IN (@1, @2)`, [hash, orphan]);
				const keys = new Set(kept.map(row => String(row.sha256)));
				const rows = { swept: keys.has(hash) ? 1 : 0, orphan: keys.has(orphan) ? 1 : 0 };
				console.log(
					"CHECK_AFTER_SWEEP",
					JSON.stringify({
						server: db.server,
						isolation,
						sweep,
						purged,
						transactions,
						swept,
						lockRows,
						held,
						after,
						rows,
					}),
				);
				expect(swept).toBe(sweep ? 1 : undefined);
				// The check locked the swept blob's key: no row there after the sweep, the row without it.
				expect(lockRows[0]).toBe(sweep ? 0 : 1);
				expect(held.length).toBeGreaterThan(0);
				expect(held).toEqual(held.map(() => "committed"));
				expect(after).toBe("committed");
				// The check deleted the old blob nothing names, after the sweep too; the other, inside the grace, stays.
				expect(rows).toEqual({ swept: sweep ? 0 : 1, orphan: 0 });
			} finally {
				await writer.end();
			}
		},
		60_000,
	);
}

// The orphan check deletes the blobs it judged by their keys, 100 to a statement. On MySQL 8.4 such a DELETE, planned
// without a hint, was a scan of the whole blob table once the statement before it had deleted its batch, and so locked
// every blob row until the check committed: a write that names an unrelated blob, and holds that blob's row shared,
// waited for it. The check is held before its COMMIT, after its last blob DELETE, with every lock its DELETEs took; a
// survivor's rewrite, which names a blob whose key sorts below all of the check's, must finish meanwhile, and each
// blob DELETE, EXPLAINed on its connection just before it runs, must read the blob table by a range or a lookup of its
// primary key. The rewrite after the check commits is the control.
for (const isolation of ["READ COMMITTED", "REPEATABLE READ"] as const) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a held orphan check's later blob delete locks no other blob row, on mysql at ${isolation}`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "", { isolation });
			await expectIsolation(db, isolation);
			// A DELETE of blob rows by their keys: not the store's privilege probe at its opening (`WHERE 1 = 0`).
			const blobDelete = /^DELETE (?:.* )?FROM \S*_blobs\b.* WHERE sha256 IN \(/;
			const sent: SentStatement[] = [];
			const explained: ExplainedStatement[] = [];
			let held: HeldClient | undefined;
			const deleter = await db.open({
				claims: false,
				wrap: client => {
					held = heldBeforeCommit(client, blobDelete, sent, explained);
					return held.client;
				},
			});
			const gate = held;
			if (!gate) throw new Error("the deleting store's client was not held");
			const survivor = await db.open({ claims: false });
			// Keys in their number's order: the survivor's blob, 1, below the session's 200, 100 to 299.
			const keys = Array.from({ length: 300 }, (_, n) => n.toString(16).padStart(64, "0"));
			const kept = keys[1] ?? "";
			const taken = keys.slice(100);
			// 201 blob rows an hour old, past the store's grace: the check judges each one the session named.
			const agedMs = Date.now() - 3_600_000;
			const blobs = [kept, ...taken];
			for (let start = 0; start < blobs.length; start += 100) {
				const batch = blobs.slice(start, start + 100);
				const tuples = batch.map((_, index) => `(@${index + 1}, 'blob', 4, 'image/png', ${agedMs})`).join(", ");
				await db.sql(
					`INSERT INTO ${db.table}_blobs (sha256, content, byte_len, mime_type, created_ms) VALUES ${tuples}`,
					batch,
				);
			}
			const survivorFile = "/z/survivor.jsonl";
			let rewrites = 0;
			const rewrite = (): Promise<string> =>
				survivor
					.writeText(
						survivorFile,
						transcript("01a1f600-0000-7000-8000-00000000000c", `blob:sha256:${kept} ${++rewrites}`),
					)
					.then(
						() => "committed",
						error => String(error).slice(0, 160),
					);
			expect(await rewrite()).toBe("committed");
			await deleter.writeText(FILE, transcript(ID, taken.map(hash => `blob:sha256:${hash}`).join(" ")));
			await deleter.drain();
			await survivor.drain();
			const [named] = await db.sql(`SELECT COUNT(*) AS n FROM ${db.table}_refs WHERE path = @1`, [FILE]);
			expect(Number(named?.n)).toBe(taken.length);
			await db.sql(`ANALYZE TABLE ${db.table}_blobs`);
			sent.length = 0;
			explained.length = 0;
			gate.close();
			const deleting = deleter.deleteSessionWithArtifacts(FILE);
			let reached = "";
			let write = "not run";
			let writing: Promise<string> | undefined;
			try {
				reached = await Promise.race([gate.paused().then(() => "held"), deleting.then(() => "finished")]);
				if (reached === "held") {
					// Its own blob's row shared, as every write that names a blob holds it: within 3 s, or it waits.
					writing = rewrite();
					write = await Promise.race([writing, Bun.sleep(3000).then(() => "waits")]);
				}
			} finally {
				gate.open();
			}
			await deleting;
			await deleter.drain();
			const ended = await writing;
			// The control: the same rewrite once the check has committed.
			const after = await rewrite();
			const deletes = sent.filter(({ sql }) => blobDelete.test(sql)).map(({ values }) => values.length);
			const plans = explained.filter(({ sql }) => blobDelete.test(sql));
			const left = await db.sql(`SELECT sha256 FROM ${db.table}_blobs ORDER BY sha256`);
			console.log(
				"ORPHAN_CHECK_DELETE",
				JSON.stringify({
					server: db.server,
					isolation,
					reached,
					write,
					ended,
					after,
					deletes,
					plans: plans.map(({ sql, plan }) => [
						sql.slice(0, 80),
						plan.map(row => `${row.table}:${row.type}:${row.key}:${row.rows}`).join(" "),
					]),
					left: left.length,
				}),
			);
			// Two plans, one EXPLAIN of each DELETE: an EXPLAIN that captured nothing would leave no plan to judge.
			expect({ reached, deletes, plans: plans.length, unbounded: unboundedPlans(plans), write, after }).toEqual({
				reached: "held",
				deletes: [100, 100],
				plans: 2,
				unbounded: [],
				write: "committed",
				after: "committed",
			});
			expect(left.map(row => String(row.sha256))).toEqual([kept]);
		},
		120_000,
	);
}

// After a delete commits, its orphan check runs in a transaction of its own (#deleteOrphansAfter). A check that fails
// leaves the blobs it did not delete to gc, and the delete stands: the call resolves. On SQLite a check whose ROLLBACK
// fails too has left the store's one connection inside that transaction, with the database's write lock, so the call
// rejects with both errors (an AggregateError), as any write of the store's does then. The check's first statement, its
// lock of the blob rows (it reads nothing before its locks), throws here, and in the last case the ROLLBACK after it
// too. The control lets the check run, and it deletes the blob an hour old that the deleted session alone named.
const CHECK_FAILURES = [
	{
		what: "an orphan check that runs deletes the old blob only the deleted session named",
		lock: false,
		rollback: false,
	},
	{
		what: "an orphan check whose blob lock fails leaves the blob, and the delete stands",
		lock: true,
		rollback: false,
	},
	{
		what: "an orphan check whose blob lock and ROLLBACK both fail rejects the delete's call with both errors",
		lock: true,
		rollback: true,
	},
] as const;
for (const call of ["unlink", "deleteSessionWithArtifacts"] as const) {
	for (const { what, lock, rollback } of CHECK_FAILURES) {
		it(`${what}, on sqlite (${call})`, async () => {
			await using db = await openLeaseDb("sqlite", "sqlite");
			// The SQLite store's lock of blob rows: it reads them, as one writer at a time holds the database.
			const blobLock = /^SELECT sha256 FROM \S*_blobs WHERE sha256 IN \(.*\) ORDER BY sha256$/;
			let armed = false;
			// The call's delete runs its DELETEs, then its COMMIT; every statement after that COMMIT is the check's.
			let deleted = false;
			let checking = false;
			const injected: string[] = [];
			let raw: SqlSessionStorageClient | undefined;
			const wrap = (client: SqlSessionStorageClient): SqlSessionStorageClient => {
				raw = client;
				const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
					unsafe(query, values) {
						if (armed && query.startsWith("DELETE ")) deleted = true;
						if (lock && checking && injected.length === 0 && blobLock.test(query)) {
							injected.push("lock");
							return Promise.reject(new Error("injected: the orphan check's blob lock failed"));
						}
						if (rollback && injected.length === 1 && query === "ROLLBACK") {
							injected.push("rollback");
							return Promise.reject(new Error("injected: the orphan check's ROLLBACK failed"));
						}
						if (deleted && query === "COMMIT") checking = true;
						return executor.unsafe(query, values);
					},
				});
				return {
					options: client.options,
					unsafe: (query, values) => exec(client).unsafe(query, values),
					transaction: callback => client.transaction(transaction => callback(exec(transaction))),
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, exec),
				};
			};
			const store = await db.open({ claims: false, wrap });
			const image = Buffer.alloc(2048, 41);
			const hash = new Bun.SHA256().update(image).digest("hex");
			store.blobTier.store(hash, image, "image/png");
			await store.drain();
			await store.writeText(FILE, transcript(ID, `blob:sha256:${hash}`));
			for (const file of [UNDER[0] ?? "", BESIDE[0] ?? ""]) await store.writeText(file, transcript(ID, "kept"));
			await store.drain();
			// An hour old, past the store's grace: the check deletes it once nothing names it.
			await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1 WHERE sha256 = @2`, [Date.now() - 3_600_000, hash]);
			armed = true;
			const outcome = await (call === "unlink" ? store.unlink(FILE) : store.deleteSessionWithArtifacts(FILE)).then(
				() => undefined,
				(error: unknown) => error,
			);
			armed = false;
			// A ROLLBACK that failed left the store's connection in its transaction: end it, as a caller would have to.
			if (rollback) await raw?.unsafe("ROLLBACK");
			const errors =
				outcome instanceof AggregateError
					? outcome.errors.map(error => (error instanceof Error ? error.message : String(error)))
					: undefined;
			const blobs = await db.sql(`SELECT sha256 FROM ${db.table}_blobs WHERE sha256 = @1`, [hash]);
			const refs = await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [FILE]);
			console.log(
				"ORPHAN_CHECK_FAILS",
				JSON.stringify({ call, lock, rollback, checking, injected, outcome: String(outcome), errors }),
			);
			// The premise: the delete committed before the check, and each injected failure was met.
			expect(checking).toBe(true);
			expect(injected).toEqual([...(lock ? ["lock"] : []), ...(rollback ? ["rollback"] : [])]);
			if (rollback) {
				expect(outcome).toBeInstanceOf(AggregateError);
				expect(errors).toEqual([
					expect.stringContaining("the orphan check's blob lock failed"),
					expect.stringContaining("the orphan check's ROLLBACK failed"),
				]);
			} else expect(outcome).toBeUndefined();
			// The delete committed before the check: the session rows and their references are gone.
			expect(await db.paths()).toEqual(call === "unlink" ? [BESIDE[0], UNDER[0]].sort() : [BESIDE[0] ?? ""].sort());
			expect(refs).toEqual([]);
			expect(blobs).toHaveLength(lock ? 1 : 0);
		});
	}
}

// A delete's orphan check locks every row it may delete before it reads a reference, a part's own parts too: a write
// that adds a reference holds the blob's row shared first, so a reference read after the lock is the last word on it.
// The session names a parted blob whose first part is itself parted (blob, part, the part's parts), all an hour old;
// the check must lock all of them, read the references only then, and delete every row.
for (const { adapter, url } of LEASE_BACKENDS.filter(({ adapter }) => adapter !== "sqlite")) {
	it.skipIf(!url)(
		`a delete's orphan check locks each row of a blob whose part is parted before it reads a reference, and deletes them all, on ${adapter}`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			// Every statement the store sends while `on`, each transaction from its opening: BEGIN or START TRANSACTION
			// as sent (PostgreSQL's, a reserved connection's), or a call of the client's transaction(), recorded as BEGIN.
			const sent: string[] = [];
			let on = false;
			const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
				unsafe(query, values) {
					if (on) sent.push(query);
					return executor.unsafe(query, values);
				},
			});
			const store = await db.open({
				claims: false,
				wrap: client => ({
					options: client.options,
					unsafe: (query, values) => exec(client).unsafe(query, values),
					transaction: callback =>
						client.transaction(transaction => {
							if (on) sent.push("BEGIN");
							return callback(exec(transaction));
						}),
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, exec),
				}),
			});
			const bytes = (length: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(length)));
			const hashOf = (data: Buffer) => new Bun.SHA256().update(data).digest("hex");
			// The part first, in three parts of its own; then the blob, whose first 320 bytes are that part.
			const part = bytes(320);
			const blob = Buffer.concat([part, bytes(320)]);
			for (const [data, maxBlobBytes] of [
				[part, 128],
				[blob, 320],
			] as const) {
				const writer = await db.open({ claims: false, maxBlobBytes });
				writer.blobTier.store(hashOf(data), data, "image/png");
				await writer.drain();
			}
			const listed = async (hash: string) =>
				(await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = @1`, [`blob:sha256:${hash}`])).map(row =>
					String(row.sha256),
				);
			const rows = async () =>
				(await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256)).sort();
			const [blobParts, partParts] = [await listed(hashOf(blob)), await listed(hashOf(part))];
			expect({
				first: blobParts.includes(hashOf(part)),
				blob: blobParts.length,
				part: partParts.length,
				rows: (await rows()).length,
			}).toEqual({ first: true, blob: 2, part: 3, rows: 6 });
			await store.writeText(FILE, transcript(ID, `blob:sha256:${hashOf(blob)}`));
			await store.drain();
			// An hour old, past the store's grace: the check judges every row.
			await db.sql(`UPDATE ${db.table}_blobs SET created_ms = @1`, [Date.now() - 3_600_000]);
			on = true;
			await store.deleteSessionWithArtifacts(FILE);
			on = false;
			const transactions: string[][] = [];
			for (const sql of sent) {
				if (/^(BEGIN|START TRANSACTION)\b/.test(sql)) transactions.push([]);
				transactions.at(-1)?.push(sql);
			}
			const locking = /(FOR UPDATE|FOR SHARE|LOCK IN SHARE MODE)$/;
			const blobLock = /^SELECT sha256 FROM \S*_blobs WHERE /;
			const isLock = (sql: string) => blobLock.test(sql) && locking.test(sql);
			// The check's transaction: the last that locks blob rows, after the delete's.
			const at = transactions.findLastIndex(statements => statements.some(isLock));
			const check = transactions[at] ?? [];
			// Its first consistent read of the rows it judges: the blob rows' ages (oldBlobs) or the references, unlocked.
			const firstRead = check.findIndex(sql => /^SELECT .*FROM \S*_(blobs|refs)\b/.test(sql) && !locking.test(sql));
			const late = check.filter((sql, index) => isLock(sql) && firstRead >= 0 && index > firstRead);
			console.log(
				"NESTED_CHECK",
				JSON.stringify({
					server: db.server,
					at,
					of: transactions.length,
					check: check.map(sql => sql.slice(0, 110)),
				}),
			);
			expect({ after: at > 0, locks: check.some(isLock), read: firstRead >= 0, late }).toEqual({
				after: true,
				locks: true,
				read: true,
				late: [],
			});
			expect(await rows()).toEqual([]);
		},
		30_000,
	);
}

/**
 * A layer beneath {@link audited} for its controls: sends the statement `plan.simple` names in Bun's simple mode, and
 * after the statement `plan.after` names, runs one more statement on the same connection, inside that statement's
 * window.
 */
function beneath(client: SqlSessionStorageClient, plan: { simple?: string; after?: string }): SqlSessionStorageClient {
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (query === plan.simple) {
				const sent = executor.unsafe(query, values) as Promise<SqlSessionStorageResult> & {
					simple?: () => Promise<SqlSessionStorageResult>;
				};
				if (!sent.simple) throw new Error("UNKNOWN: the client has no simple mode");
				return sent.simple();
			}
			const result = await executor.unsafe(query, values);
			if (query === plan.after) await executor.unsafe("SELECT 1 AS injected");
			return result;
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(exec(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
}

/** A statement the audit's controls run, and whether the census, the tripwire or the counters must flag it. */
interface AuditCase {
	what: string;
	flagged: boolean;
	sql: string;
	/** Bound values; none at all when absent (Bun then sends the text as it is, a second statement in it too). */
	values?: unknown[];
	/** Statements sent before and after `sql` in its transaction. */
	before?: string[];
	after?: string[];
	/** Through the audited client (the default), in simple mode, with one more statement inside its window, or not. */
	via?: "simple" | "injected" | "another client";
	/** Rows outside the directory the statement takes by design: the tripwire leaves them, the census passes them. */
	spare?: string[];
	/** Without the tripwire, so that the census alone judges it. */
	untripped?: boolean;
	servers?: Array<"mysql" | "mariadb">;
}

// The instruments must see what they guard against. Through the store's audited client, over a filled store, each
// statement below runs in a transaction that is rolled back, with the tripwire holding every row outside the directory
// until the statement is done (or waits), and the census reading every such row before the rollback; each must be
// flagged, or not, as written. The cases include each spelling the old audit sorted by its words and missed, ranges
// that end a few rows past the directory, and statements the audit cannot see at all (another client, a second
// statement in one text, a statement beneath the audit inside another's window). Then each way a statement reaches the
// server must be measured on its own connection.
for (const isolation of ["READ COMMITTED", "REPEATABLE READ"] as const) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`the census, the tripwire and the counters flag each statement that locks or steps through rows outside the directory, on mysql at ${isolation}`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "", { isolation });
			await expectIsolation(db, isolation);
			const statements: AuditedStatement[] = [];
			let on = false;
			const plan: { simple?: string; after?: string } = {};
			const wrapped: { client?: SqlSessionStorageClient } = {};
			const store = await db.open({
				claims: false,
				wrap: inner => {
					wrapped.client = audited(beneath(inner, plan), statements, () => on);
					return wrapped.client;
				},
			});
			const client = wrapped.client;
			if (!client) throw new Error("the store's client was not audited");
			const outside = await fillDirectory(db, store);
			// A table of the test's own, shaped as a store's table keyed by path, with a row at every session row's path:
			// the cases below lock and step through its rows. It, the function and the procedure below are dropped in
			// the last finally, whatever fails after the table's CREATE.
			const probe = `${db.table}_probe`;
			const fn = `${db.table}_scan`;
			const proc = `${db.table}_touch`;
			try {
				await db.sql(
					`CREATE TABLE ${probe} (path VARCHAR(512) NOT NULL PRIMARY KEY, summary TEXT NOT NULL, ` +
						"mtime BIGINT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
				);
				const sessions = await db.paths();
				for (let start = 0; start < sessions.length; start += 100) {
					const batch = sessions.slice(start, start + 100);
					const tuples = batch.map((_, index) => `(@${index + 1}, '{}', 0)`).join(", ");
					await db.sql(`INSERT INTO ${probe} (path, summary, mtime) VALUES ${tuples}`, batch);
				}
				// The first key of the probe table and four more right after it, outside the directory.
				const edge = "!/edge/One.jsonl";
				const edgeOutside = Array.from({ length: 4 }, (_, index) => `!/outside/${index}`);
				for (const path of [edge, ...edgeOutside])
					await db.sql(`INSERT INTO ${probe} (path, summary, mtime) VALUES (@1, '{}', 0)`, [path]);
				// Two keys for an index merge: one row of the directory and two outside it.
				await db.sql(
					`ALTER TABLE ${probe} ADD probe_a INT NOT NULL DEFAULT 0, ADD probe_b INT NOT NULL DEFAULT 0, ` +
						`ADD KEY ${db.table}_pa (probe_a), ADD KEY ${db.table}_pb (probe_b)`,
				);
				await db.sql(`UPDATE ${probe} SET probe_a = 1 WHERE path IN (@1, @2)`, [UNDER[2], FAR[1]]);
				await db.sql(`UPDATE ${probe} SET probe_b = 1 WHERE path = @1`, [FAR[23]]);
				await db.sql(`ANALYZE TABLE ${probe}`);
				await db.sql(
					`CREATE FUNCTION ${fn}() RETURNS INT READS SQL DATA BEGIN DECLARE n INT; ` +
						`SELECT COUNT(*) INTO n FROM ${probe} WHERE mtime < 0 FOR UPDATE; RETURN n; END`,
				);
				await db.sql(`CREATE PROCEDURE ${proc}() UPDATE ${probe} SET mtime = mtime + 1 WHERE mtime >= 0`);
				const rows = [...outside, edge, ...edgeOutside].sort();
				const reads = keyReads(db, rows, ["_probe"]);
				const none = `FROM ${probe} WHERE mtime < 0`;
				const every = `FROM ${probe} WHERE mtime >= 0`;
				const range = `SELECT path, mtime FROM ${probe} FORCE INDEX (PRIMARY) WHERE path >= ? AND path <= ? AND REVERSE(path) = REVERSE(?)`;
				const forced = `DELETE /*+ INDEX(${probe} PRIMARY) */ /*M! ${probe} */ FROM ${probe} /*M! FORCE INDEX (PRIMARY) */`;
				const rightmost = [...UNDER, ...BULK].sort().at(-1) ?? "";
				const keyed = `SELECT path, mtime FROM ${probe} WHERE path = ? FOR UPDATE`;
				const written: AuditCase[] = [
					{
						what: "a keyed locking read of a row of the directory",
						flagged: false,
						sql: keyed,
						values: [UNDER[2]],
					},
					{
						what: "a keyed locking read of a row outside the directory, without the tripwire",
						flagged: true,
						sql: keyed,
						values: [FAR[1]],
						untripped: true,
					},
					{ what: "a locking scan", flagged: true, sql: `SELECT path, mtime ${none} FOR UPDATE`, values: [] },
					{
						what: "a DELETE that scans the table, behind comments at its start, and matches no row",
						flagged: true,
						sql: `/* trace */ -- note\n# more\n  /* two */ DELETE ${none}`,
						values: [],
					},
					{
						what: "a locking scan behind comments at its end",
						flagged: true,
						sql: `SELECT path, mtime ${none} FOR UPDATE /* trace */ -- note`,
						values: [],
					},
					{
						what: "a locking scan with a comment inside its locking clause",
						flagged: true,
						sql: `SELECT path, mtime ${none} FOR /* trace */ UPDATE`,
						values: [],
					},
					{
						what: "a locking scan with a line comment inside its locking clause",
						flagged: true,
						sql: `SELECT path, mtime ${none} FOR -- trace\nUPDATE`,
						values: [],
					},
					{
						what: "a share-locking scan with a comment inside its locking clause",
						flagged: true,
						sql: `SELECT path, mtime ${none} LOCK /* trace */ IN SHARE MODE`,
						values: [],
					},
					{
						what: "a locking scan ending in a semicolon",
						flagged: true,
						sql: `SELECT path, mtime ${none} FOR UPDATE;`,
						values: [],
					},
					{
						what: "a locking scan in a scalar subquery",
						flagged: true,
						sql: `SELECT (SELECT COUNT(*) ${none} FOR UPDATE) AS n`,
						values: [],
					},
					{
						what: "a locking scan in a SET",
						flagged: true,
						sql: `SET @omp_audit = (SELECT COUNT(*) ${none} FOR UPDATE)`,
						values: [],
					},
					{
						what: "a locking scan into a variable",
						flagged: true,
						sql: `SELECT COUNT(*) ${none} FOR UPDATE INTO @omp_audit`,
						values: [],
					},
					{
						what: "a locking scan of one table (FOR UPDATE OF)",
						flagged: true,
						sql: `SELECT path, mtime ${none} FOR UPDATE OF ${probe}`,
						values: [],
						servers: ["mysql"],
					},
					{
						what: "a locking scan with a comment before NOWAIT",
						flagged: true,
						sql: `SELECT path, mtime ${none} FOR UPDATE /* trace */ NOWAIT`,
						values: [],
					},
					{
						what: "a locking scan with a bounded wait (WAIT 1)",
						flagged: true,
						sql: `SELECT path, mtime ${none} FOR UPDATE WAIT 1`,
						values: [],
						servers: ["mariadb"],
					},
					{
						// It skips each row the tripwire holds, and at READ COMMITTED keeps no lock on a row it does not
						// match: only the census at REPEATABLE READ sees the rows it stepped through.
						what: "a locking scan that skips locked rows (SKIP LOCKED), without the tripwire",
						flagged: isolation === "REPEATABLE READ",
						sql: `SELECT path, mtime ${none} FOR UPDATE SKIP LOCKED`,
						values: [],
						untripped: true,
					},
					{
						what: "an UPDATE of every row behind SET STATEMENT with a comment, without the tripwire",
						flagged: true,
						sql: `SET /* trace */ STATEMENT innodb_lock_wait_timeout = 1 FOR UPDATE ${probe} SET mtime = mtime + 1 WHERE mtime >= 0`,
						values: [],
						untripped: true,
						servers: ["mariadb"],
					},
					{ what: "a stored function's locking scan", flagged: true, sql: `SELECT ${fn}() AS n`, values: [] },
					{ what: "a procedure's UPDATE of every row", flagged: true, sql: `CALL ${proc}()`, values: [] },
					{
						what: "an UPDATE of every row, prepared in SQL and run by EXECUTE",
						flagged: true,
						sql: "EXECUTE omp_audit",
						values: [],
						before: [`PREPARE omp_audit FROM 'UPDATE ${probe} SET mtime = mtime + 1 WHERE mtime >= 0'`],
						after: ["DEALLOCATE PREPARE omp_audit"],
					},
					{
						what: "two statements in one text, both plain reads",
						flagged: true,
						sql: "SELECT 1; SELECT 2",
						values: [],
					},
					{
						what: "two statements in one text, an UPDATE of every row second, sent with no values",
						flagged: true,
						sql: `SELECT 1; UPDATE ${probe} SET mtime = mtime + 1 WHERE mtime >= 0`,
					},
					{
						what: "two statements in one text, both plain reads, in simple mode",
						flagged: true,
						sql: "SELECT 3; SELECT 4",
						via: "simple",
					},
					{
						what: "a keyed locking read of a row of the directory, with a statement of its connection inside its window",
						flagged: true,
						sql: keyed,
						values: [UNDER[1]],
						via: "injected",
					},
					{
						what: "a locking read of every row through another client",
						flagged: true,
						sql: `SELECT path, mtime ${every} FOR UPDATE`,
						values: [],
						via: "another client",
					},
					{
						what: "an index merge of two keys, two of its three rows outside the directory",
						flagged: true,
						sql: `SELECT /*+ INDEX_MERGE(${probe} ${db.table}_pa, ${db.table}_pb) */ path, mtime FROM ${probe} WHERE probe_a = 1 OR probe_b = 1 FOR UPDATE`,
						values: [],
					},
					{
						what: "a locking read of a broad range of the primary key, for one row of the directory",
						flagged: true,
						sql: `SELECT path, mtime FROM ${probe} FORCE INDEX (PRIMARY) WHERE path >= ? AND REVERSE(path) = REVERSE(?) FOR UPDATE`,
						values: ["/", UNDER[2]],
					},
					{
						what: "a DELETE of a broad range of the primary key, of one row of the directory",
						flagged: true,
						sql: `${forced} WHERE path >= ? AND REVERSE(path) = REVERSE(?)`,
						values: ["/", UNDER[2]],
					},
					{
						what: "a locking range from the first row of the padding before the directory to its first row",
						flagged: true,
						sql: `${range} FOR UPDATE`,
						values: [NEAR_LEFT[0], UNDER[2], UNDER[2]],
					},
					{
						what: "a locking range from the last row of the padding before the directory to its first row",
						flagged: true,
						sql: `${range} FOR UPDATE`,
						values: [NEAR_LEFT.at(-1), UNDER[2], UNDER[2]],
					},
					{
						what: "a locking range from the table's first key to four rows past it, for that key",
						flagged: true,
						sql: `SELECT path, mtime FROM ${probe} FORCE INDEX (PRIMARY) WHERE path <= ? AND REVERSE(path) = REVERSE(?) FOR UPDATE`,
						values: [edgeOutside.at(-1), edge],
						spare: [edge],
					},
					{
						what: "a locking range from the directory's last row to the first row of the padding after it",
						flagged: true,
						sql: `${range} ORDER BY path FOR UPDATE`,
						values: [rightmost, NEAR_RIGHT[0], rightmost],
					},
					{
						what: "the same range read backwards",
						flagged: true,
						sql: `${range} ORDER BY path DESC FOR UPDATE`,
						values: [rightmost, NEAR_RIGHT[0], rightmost],
					},
					{
						// At READ COMMITTED MySQL reads each row the tripwire holds, and does not match, without waiting for
						// it (a semi-consistent read): only the counters see the scan. MariaDB 11.8 waits for the row.
						what: "an UPDATE that scans the table for one row of the directory",
						flagged: true,
						sql: `UPDATE ${probe} SET mtime = mtime + 1 WHERE REVERSE(path) = REVERSE(?)`,
						values: [UNDER[2]],
					},
					{
						// At READ COMMITTED both servers release the lock of each row it read and did not match: with no
						// tripwire, only the counters see the scan, on MariaDB too.
						what: "an UPDATE that scans the table for one row of the directory, without the tripwire",
						flagged: true,
						sql: `UPDATE ${probe} SET mtime = mtime + 1 WHERE REVERSE(path) = REVERSE(?)`,
						values: [UNDER[2]],
						untripped: true,
					},
					{
						what: "an UPDATE of a range from the padding before the directory to its first row",
						flagged: true,
						sql: `UPDATE ${probe} FORCE INDEX (PRIMARY) SET mtime = mtime + 1 WHERE path >= ? AND path <= ? AND REVERSE(path) = REVERSE(?)`,
						values: [NEAR_LEFT[0], UNDER[2], UNDER[2]],
					},
				];
				const cases = written.filter(({ servers }) => !servers || servers.some(server => server === db.server));
				const census = await sideConnection(db);
				const wire = await sideConnection(db);
				const watcher = await sideConnection(db);
				const other = await sideConnection(db, false);
				const idle = await sideConnection(db, false);
				const rollback = new Error("rolled back");
				const results: Array<{
					what: string;
					flagged: boolean;
					error?: string;
					stopped?: string;
					waits: LockWait[];
					refused: string[];
					findings: string[];
				}> = [];
				const routes: Array<Record<string, unknown>> = [];
				on = true;
				try {
					for (const entry of cases) {
						const from = statements.length;
						const spare = new Set(entry.spare ?? []);
						// The tripwire holds the probe table's rows too: at READ COMMITTED a locking scan keeps no lock on a
						// row it does not match, so only the tripwire's lock, which it waits for, shows the rows it steps onto.
						const tripped = entry.untripped
							? undefined
							: await tripwire(
									wire.connection,
									keyReads(
										db,
										rows.filter(path => !spare.has(path)),
										["_probe"],
									),
								);
						const waits: LockWait[] = [];
						let refused: Refusal[] = [];
						let error: string | undefined;
						let stopped: string | undefined;
						const send = async (executor: SqlSessionStorageTransaction) => {
							for (const statement of entry.before ?? []) await executor.unsafe(statement);
							await (entry.values === undefined
								? executor.unsafe(entry.sql)
								: executor.unsafe(entry.sql, entry.values));
							for (const statement of entry.after ?? []) await executor.unsafe(statement);
						};
						const body = async (executor: SqlSessionStorageTransaction) => {
							const sending = send(executor).catch(caught => {
								// The server refused it a lock the tripwire holds: NOWAIT, or a bounded wait that ran out.
								const text = String(caught).slice(0, 160);
								if (tripped && LOCK_REFUSED.test(text)) stopped = text;
								else error = text;
							});
							await watched(sending, watcher.connection, tripped, waits);
							await tripped?.release();
							refused = (await lockCensus(census.connection, reads)).refused.filter(
								({ path }) => !spare.has(path),
							);
							throw rollback;
						};
						plan.simple = entry.via === "simple" ? entry.sql : undefined;
						plan.after = entry.via === "injected" ? entry.sql : undefined;
						try {
							if (entry.via === "another client") {
								await other.connection.unsafe("START TRANSACTION");
								try {
									await body(other.connection as unknown as SqlSessionStorageTransaction);
								} finally {
									await other.connection.unsafe("ROLLBACK");
								}
							} else await client.transaction(body);
						} catch (caught) {
							if (caught !== rollback) error ??= `transaction: ${String(caught).slice(0, 160)}`;
						} finally {
							await tripped?.release();
						}
						const findings = auditFindings(statements.slice(from));
						results.push({
							what: entry.what,
							flagged: waits.length > 0 || stopped !== undefined || refused.length > 0 || findings.length > 0,
							error,
							stopped,
							waits,
							refused: refused.slice(0, 4).map(({ index, path }) => `${index} ${path}`),
							findings: findings.slice(0, 4),
						});
					}
					plan.simple = undefined;
					plan.after = undefined;
					// Each way a statement reaches the server: a broad locking read for one row of the directory steps
					// through the table on its own connection, and a connection that ran nothing meanwhile does not move.
					const broad = `SELECT path, mtime FROM ${probe} FORCE INDEX (PRIMARY) WHERE path >= ? AND REVERSE(path) = REVERSE(?) FOR UPDATE`;
					const idleExecutor = idle.connection as unknown as SqlSessionStorageTransaction;
					const idleCost = await counterReadCost(idleExecutor);
					for (const via of ["alone", "reserved", "transaction", "two at once"] as const) {
						const from = statements.length;
						const idleBefore = await readCounters(idleExecutor);
						if (via === "alone") await client.unsafe(broad, ["/", UNDER[2]]);
						else if (via === "reserved") {
							const connection = await client.reserve?.();
							if (!connection) throw new Error("UNKNOWN: the audited client has no reserve()");
							try {
								await connection.unsafe(broad, ["/", UNDER[2]]);
							} finally {
								await connection.release();
							}
						} else {
							await client
								.transaction(async transaction => {
									if (via === "transaction") await transaction.unsafe(broad, ["/", UNDER[2]]);
									else
										await Promise.all([
											transaction.unsafe(broad, ["/", UNDER[2]]),
											transaction.unsafe(keyed, [UNDER[1]]),
										]);
									throw rollback;
								})
								.catch(caught => {
									if (caught !== rollback) throw caught;
								});
						}
						const idleWindow = less(await readCounters(idleExecutor), idleBefore, idleCost);
						const mine = statements.slice(from);
						const wide = mine.find(({ sql }) => sql === broad);
						const one = mine.find(({ sql }) => sql === keyed);
						routes.push({
							via,
							connection: wide?.connection,
							steps: wide?.steps,
							taken: wide?.taken,
							statements: wide?.statements,
							select: wide?.select,
							keyed: one && {
								steps: one.steps,
								taken: one.taken,
								statements: one.statements,
								findings: auditFindings([one]),
							},
							idleSteps: idleWindow.Handler_read_next + idleWindow.Handler_read_rnd_next,
						});
					}
				} finally {
					on = false;
					for (const side of [census, wire, watcher, other, idle]) await side.end();
				}
				console.log(
					"AUDIT_CONTROLS",
					JSON.stringify({ server: db.server, isolation, results, routes, idle: idle.id }),
				);
				expect(results.map(({ what, flagged, error }) => ({ what, flagged, error }))).toEqual(
					cases.map(({ what, flagged }) => ({ what, flagged, error: undefined })),
				);
				for (const route of routes) {
					expect(route).toMatchObject({ taken: 1, statements: 1, select: true, idleSteps: 0 });
					expect(Number(route.steps)).toBeGreaterThanOrEqual(BULK.length);
					expect(Number(route.connection)).toBeGreaterThan(0);
					expect(route.connection).not.toBe(idle.id);
				}
				expect(routes.map(({ via }) => via)).toEqual(["alone", "reserved", "transaction", "two at once"]);
				expect(routes.at(-1)?.keyed).toEqual({ steps: 0, taken: 1, statements: 1, findings: [] });
			} finally {
				await db.sql(`DROP FUNCTION IF EXISTS ${fn}`).catch(() => undefined);
				await db.sql(`DROP PROCEDURE IF EXISTS ${proc}`).catch(() => undefined);
				await db.sql(`DROP TABLE IF EXISTS ${probe}`).catch(() => undefined);
			}
		},
		180_000,
	);
}

// A session at `<dir>/.jsonl` has its artifacts directory at `<dir>/`, so every path its delete names lies under the
// directory: the lock then reads the directory's range alone, with no list of keys (never an empty `IN ()`).
for (const { adapter, url } of LEASE_BACKENDS.filter(({ adapter }) => adapter !== "sqlite")) {
	it.skipIf(!url)(
		`a directory delete whose named paths all lie under its directory locks by the directory's range alone, on ${adapter}`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const locks: SentStatement[] = [];
			const deleter = await db.open({ claims: false, wrap: client => recording(client, LOCK_UNDER, locks) });
			const session = `${STEM}/.jsonl`;
			const under = [session, `${STEM}/One.jsonl`, `${STEM}/deep/Two.jsonl`];
			const beside = [FILE, ...BESIDE];
			for (const file of [...under, ...beside]) await deleter.writeText(file, transcript(ID, "kept"));
			await deleter.drain();
			await deleter.deleteSessionWithArtifacts(session);
			await deleter.drain();
			console.log("COVERED_DIRECTORY_LOCK", JSON.stringify({ adapter, locks }));
			expect(locks).toHaveLength(1);
			const [lock] = locks;
			expect(lock?.sql).not.toContain(" IN (");
			expect(lock?.values.filter(value => String(value).endsWith(".jsonl"))).toEqual([]);
			expect((await db.paths()).sort()).toEqual([...beside].sort());
		},
		60_000,
	);
}

for (const indexed of [true, false]) {
	it.skipIf(!process.env.OMP_TEST_SQL_POSTGRES_URL)(
		`a first writer overtaken by a directory delete fails ${indexed ? "with" : "without"} the parts C index`,
		async () => {
			await using db = await openLeaseDb("postgres", process.env.OMP_TEST_SQL_POSTGRES_URL ?? "");
			const deleter = await db.open({ claims: false });
			if (!indexed) await db.sql(`DROP INDEX ${db.table}_ppath`);
			await deleter.writeText(FILE, transcript(ID, "parent"));
			let gate: GatedClient | undefined;
			const writer = await db.open({
				claims: false,
				wrap: client => {
					gate = gatedClient(client, /^SELECT byte_len FROM .* WHERE path = /, "before");
					return gate.client;
				},
			});
			gate!.close();
			const child = `${STEM}/First.jsonl`;
			const writing = writer.writeLinesAtomic(child, [transcript(ID, "first")]).then(
				() => undefined,
				error => error,
			);
			try {
				await gate!.paused();
				expect(
					(
						await db.sql(
							`SELECT path FROM ${db.table}_parts WHERE path COLLATE "C" >= @1 AND path COLLATE "C" < @2`,
							[`${child}#staging-`, `${child}#staging.`],
						)
					).length,
				).toBeGreaterThan(0);
				await deleter.deleteSessionWithArtifacts(FILE);
			} finally {
				gate!.open();
			}
			expect(await writing).toBeInstanceOf(SessionWriteConflictError);
			expect(await db.row(child)).toBeUndefined();
			expect(await db.sql(`SELECT path FROM ${db.table}_parts`)).toEqual([]);
			console.log("FIRST_WRITE_OVERTAKEN", JSON.stringify({ indexed, failed: true, parts: 0 }));
		},
		60_000,
	);
}
