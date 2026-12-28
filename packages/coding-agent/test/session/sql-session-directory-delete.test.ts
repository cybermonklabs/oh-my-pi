import { expect, it } from "bun:test";
import { SQL } from "bun";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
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
 * the transaction deletes).
 */
function heldBeforeCommit(
	client: SqlSessionStorageClient,
	match: RegExp,
	into: SentStatement[],
	explained?: ExplainedStatement[],
): HeldClient {
	let gate: PromiseWithResolvers<void> | undefined;
	let reached = Promise.withResolvers<void>();
	return {
		client: {
			options: client.options,
			unsafe: (query, values) => client.unsafe(query, values),
			transaction: callback =>
				client.transaction(async transaction => {
					let matched = false;
					await callback({
						async unsafe(query, values) {
							into.push({ sql: query, values: [...(values ?? [])] });
							matched ||= match.test(query);
							if (gate && explained && LOCKING.test(query)) {
								const plan = (await transaction.unsafe(
									`EXPLAIN ${query}`,
									values,
								)) as ExplainedStatement["plan"];
								explained.push({ sql: query, values: [...(values ?? [])], plan });
							}
							return transaction.unsafe(query, values);
						},
					});
					if (!matched || !gate) return;
					reached.resolve();
					await gate.promise;
				}),
			end: () => client.end?.() ?? Promise.resolve(),
			...reserveWrapped(client, connection => connection),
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
							expect(found.filter(node => indexed || node["Relation Name"] !== `${db.table}_parts`)).toEqual([]);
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
						if (adapter === "sqlite")
							expect(
								plan.some(
									row =>
										String(row.detail).includes("SEARCH") && String(row.detail).includes("path>? AND path<?"),
								),
							).toBe(true);
						else
							expect(
								plan.some(row => row.key === "PRIMARY" && ["range", "index_merge"].includes(String(row.type))),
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

// Every statement a directory delete sends through the store's client, on MySQL and MariaDB at both isolation levels,
// over a store whose tables hold hundreds of rows, most of them under the deleted directory. Each statement that takes
// row locks (a DELETE, an UPDATE, a locking read) is EXPLAINed on its own connection, in its transaction, just before
// it runs, and must read every table by a key: a scan of the table (ALL) or of a whole key (index), or a read with no
// key, locks rows outside the directory until the delete commits. The rows above each guard one statement; this one
// guards the statements nobody listed. Before it, the delete of the spend rows (`DELETE FROM <table>_spend WHERE path
// IN (…)`) was planned as ALL on MySQL 8.4 and MariaDB 11.8.

/** A statement the store sent, and the plan EXPLAIN gave it just before it ran when it takes row locks. */
interface AuditedStatement extends SentStatement {
	plan?: Array<Record<string, unknown>>;
}

/** A statement that takes row locks on MySQL or MariaDB: a DELETE, an UPDATE or a locking read. */
const TAKES_ROW_LOCKS = /^(?:DELETE|UPDATE)\b|\b(?:FOR UPDATE|FOR SHARE|LOCK IN SHARE MODE)(?: NOWAIT| SKIP LOCKED)?$/i;

/**
 * `client`, which, while `on()`, records every statement the store sends through it (alone, in a transaction, or on a
 * reserved connection) into `into`, EXPLAINs each one that takes row locks on the same connection just before it
 * runs, and records each transaction's isolation level into `levels`.
 */
function audited(
	client: SqlSessionStorageClient,
	into: AuditedStatement[],
	levels: string[],
	on: () => boolean,
): SqlSessionStorageClient {
	const exec = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (on()) {
				const sent: AuditedStatement = { sql: query, values: [...(values ?? [])] };
				if (TAKES_ROW_LOCKS.test(query.trim()))
					sent.plan = (await executor.unsafe(`EXPLAIN ${query}`, values)) as AuditedStatement["plan"];
				into.push(sent);
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => exec(client).unsafe(query, values),
		transaction: callback =>
			client.transaction(async transaction => {
				if (on()) {
					const [row] = (await transaction.unsafe("SELECT @@session.transaction_isolation AS level")) as Array<
						Record<string, unknown>
					>;
					levels.push(String(row?.level).replaceAll("-", " "));
				}
				return callback(exec(transaction));
			}),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, exec),
	};
}

/** The session rows outside the deleted directory, written with their spend rows: one sorts before it, one after. */
const AROUND = ["/outer/left.jsonl", "/z/right.jsonl"];
/** 399 more session rows under the directory, each with a part, a spend row, a reference and an id row. */
const BULK = Array.from({ length: 399 }, (_, index) => `${STEM}/bulk/${String(index).padStart(4, "0")}.jsonl`);

/**
 * Fill `store` for a directory delete of {@link FILE}: the session, {@link UNDER}, {@link BESIDE} and {@link AROUND}
 * written through the store with a reference to one blob, {@link BULK} and a staged part under the directory inserted
 * beside them, a spend row for every session row, and fresh statistics on every table. Returns the paths outside the
 * directory, which the delete keeps.
 */
async function fillDirectory(db: LeaseDb, store: SqlSessionStorage): Promise<string[]> {
	const image = Buffer.alloc(2048, 9);
	const hash = new Bun.SHA256().update(image).digest("hex");
	store.blobTier.store(hash, image, "image/png");
	await store.drain();
	for (const file of [FILE, ...UNDER, ...BESIDE, ...AROUND])
		await store.writeText(file, transcript(ID, `blob:sha256:${hash}`));
	await store.drain();
	const insert = async (relation: string, columns: string, row: (path: string, index: number) => unknown[]) => {
		const width = row(BULK[0] ?? "", 0).length;
		for (let start = 0; start < BULK.length; start += 100) {
			const batch = BULK.slice(start, start + 100);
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
	await insert(`${db.table}_ids`, "path, session_id", (_, index) => [
		BULK[index],
		`01a1f600-0000-7000-8000-${String(index).padStart(12, "0")}`,
	]);
	await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, 0, 'staged')`, [
		`${STEM}/Unpublished.jsonl#staging-1796462400000-dead`,
	]);
	const spendRows = [...BULK, FILE, ...UNDER, ...BESIDE, ...AROUND];
	for (let start = 0; start < spendRows.length; start += 100) {
		const batch = spendRows.slice(start, start + 100);
		await db.sql(
			`INSERT IGNORE INTO ${db.table}_spend (path, summary, mtime) VALUES ${batch.map((_, index) => `(@${index + 1}, '{}', 0)`).join(", ")}`,
			batch,
		);
	}
	for (const suffix of ["", "_parts", "_refs", "_ids", "_spend"]) await db.sql(`ANALYZE TABLE ${db.table}${suffix}`);
	return [...BESIDE, ...AROUND].sort();
}

/** The statements of `audited` whose plan reads a table by a scan (ALL), a scan of a whole key (index) or no key. */
function scanningStatements(audited: readonly AuditedStatement[]): string[] {
	return audited
		.filter(({ plan }) =>
			plan?.some(row => row.table !== null && (["ALL", "index"].includes(String(row.type)) || row.key === null)),
		)
		.map(
			({ sql, plan }) =>
				`${sql.slice(0, 100)} :: ${plan?.map(row => `${row.table}:${row.type}:${row.key}`).join(" ")}`,
		);
}

for (const isolation of ["READ COMMITTED", "REPEATABLE READ"] as const) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`every statement of a directory delete that takes row locks reads each table by a key, on mysql at ${isolation}`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
			const [global] = await db.sql("SELECT @@global.transaction_isolation AS level");
			const before = String(global?.level).replaceAll("-", " ");
			await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${isolation}`);
			try {
				const statements: AuditedStatement[] = [];
				const levels: string[] = [];
				let on = false;
				const store = await db.open({
					claims: false,
					wrap: client => audited(client, statements, levels, () => on),
				});
				const outside = await fillDirectory(db, store);
				on = true;
				await store.deleteSessionWithArtifacts(FILE);
				await store.drain();
				on = false;
				const locking = statements.filter(({ plan }) => plan !== undefined);
				// Each table that held rows under the directory, and whether a locking statement of the delete named it.
				const tables = Object.fromEntries(
					["", "_parts", "_refs", "_ids", "_spend"].map(suffix => [
						`${db.table}${suffix}`,
						locking.some(({ sql }) => new RegExp(`\\b${db.table}${suffix}\\b`).test(sql)),
					]),
				);
				const shapes: Record<string, number> = {};
				for (const { sql, plan } of locking) {
					const key = `${sql.slice(0, 80)} :: ${plan?.map(row => `${row.table}:${row.type}:${row.key}:${row.rows}`).join(" ")}`;
					shapes[key] = (shapes[key] ?? 0) + 1;
				}
				console.log(
					"DIRECTORY_DELETE_STATEMENTS",
					JSON.stringify({
						server: db.server,
						isolation,
						captured: statements.length,
						locking: locking.length,
						levels: [...new Set(levels)],
						tables,
						shapes,
					}),
				);
				// An empty capture is no pass: the delete sent statements, some taking row locks on each table it cleared.
				expect(statements.length).toBeGreaterThan(0);
				expect(locking.length).toBeGreaterThan(0);
				expect(Object.values(tables).every(Boolean)).toBe(true);
				expect([...new Set(levels)]).toEqual([isolation]);
				expect(scanningStatements(locking)).toEqual([]);
				expect((await db.paths()).sort()).toEqual(outside);
				for (const suffix of ["_parts", "_spend", "_refs", "_ids"]) {
					const paths = await db.sql(`SELECT DISTINCT path FROM ${db.table}${suffix}`);
					expect(paths.map(row => String(row.path)).sort()).toEqual(outside);
				}
			} finally {
				await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${before}`);
			}
		},
		60_000,
	);
}

// A directory delete deletes the spend rows of the session rows it locked. Planned as a scan of the spend table, at
// REPEATABLE READ that DELETE locked every spend row, so a write to any other session's spend row waited until the
// delete committed (MySQL 8.4 and MariaDB 11.8). The delete is held open after its last statement, before its COMMIT,
// so the write meets every lock it takes; the same write after the commit is the control. At READ COMMITTED InnoDB
// releases the locks of rows a scan does not match, so that level is the control for the premise.
for (const isolation of ["READ COMMITTED", "REPEATABLE READ"] as const) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a directory delete leaves the spend rows outside its directory writable, on mysql at ${isolation}`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
			const [global] = await db.sql("SELECT @@global.transaction_isolation AS level");
			const before = String(global?.level).replaceAll("-", " ");
			await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${isolation}`);
			const writer = new SQL({ url: db.dsn, max: 1 });
			try {
				const sent: SentStatement[] = [];
				let held: HeldClient | undefined;
				const store = await db.open({
					claims: false,
					wrap: client => {
						held = heldBeforeCommit(client, LOCK_UNDER, sent);
						return held.client;
					},
				});
				const gate = held;
				if (!gate) throw new Error("the deleting store's client was not held");
				const outside = await fillDirectory(db, store);
				await writer.unsafe("SET SESSION innodb_lock_wait_timeout = 2");
				const update = `UPDATE ${db.table}_spend SET mtime = mtime + 1 WHERE path = ?`;
				gate.close();
				const deleting = store.deleteSessionWithArtifacts(FILE);
				let reached = "";
				const writes: string[] = [];
				try {
					reached = await Promise.race([gate.paused().then(() => "held"), deleting.then(() => "finished")]);
					if (reached === "held") for (const path of AROUND) writes.push(await attempt(writer, update, [path]));
				} finally {
					gate.open();
				}
				await deleting;
				// The control: the same writes go through once the delete has committed.
				const after: string[] = [];
				for (const path of AROUND) after.push(await attempt(writer, update, [path]));
				const spendDelete = sent.some(({ sql }) => /^DELETE\b.*_spend\b/.test(sql));
				console.log(
					"SPEND_ROWS_LOCK",
					JSON.stringify({ server: db.server, isolation, reached, spendDelete, writes, after }),
				);
				expect({ reached, spendDelete, writes, after }).toEqual({
					reached: "held",
					spendDelete: true,
					writes: AROUND.map(() => "committed"),
					after: AROUND.map(() => "committed"),
				});
				expect((await db.paths()).sort()).toEqual(outside);
			} finally {
				await writer.end();
				await db.sql(`SET GLOBAL TRANSACTION ISOLATION LEVEL ${before}`);
			}
		},
		60_000,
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
