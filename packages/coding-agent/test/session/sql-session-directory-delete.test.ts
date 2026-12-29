import { expect, it } from "bun:test";
import { SQL } from "bun";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import {
	gatedClient,
	type GatedClient,
	LEASE_BACKENDS,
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

/** Which of `rows` (a table and a path) another transaction holds a lock on: a `NOWAIT` lock of each fails. */
async function heldRows(probe: SQL, table: string, rows: Array<[string, string]>): Promise<Record<string, boolean>> {
	const held: Record<string, boolean> = {};
	for (const [name, path] of rows) {
		const key = `${name.slice(table.length) || "session"} ${path}`;
		try {
			await probe.transaction(transaction =>
				transaction.unsafe(`SELECT path FROM ${name} WHERE path = ? FOR UPDATE NOWAIT`, [path]),
			);
			held[key] = false;
		} catch (error) {
			if (!/NOWAIT is set/.test(String(error))) throw error;
			held[key] = true;
		}
	}
	return held;
}

/** A session's row and its parts, as {@link heldRows} probes them. */
const rowAndParts = (table: string, path: string): Array<[string, string]> => [
	[table, path],
	[`${table}_parts`, path],
];

/** `client`, which runs `after` after each statement of its transactions, before the statement's result returns. */
function afterStatements(
	client: SqlSessionStorageClient,
	after: (query: string, values: unknown[]) => Promise<void> | void,
): SqlSessionStorageClient {
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback =>
			client.transaction(transaction =>
				callback({
					async unsafe(query, values) {
						const result = await transaction.unsafe(query, values);
						await after(query, [...(values ?? [])]);
						return result;
					},
				}),
			),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => connection),
	};
}

/** `client`, whose transactions run at `level`, whatever the server's default level (MySQL). */
function atLevel(
	client: SqlSessionStorageClient,
	level: "READ COMMITTED" | "REPEATABLE READ",
): SqlSessionStorageClient {
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback =>
			client.transaction(async transaction => {
				// The client began the transaction at the session's level: begin it again, at `level`.
				await transaction.unsafe("ROLLBACK");
				await transaction.unsafe(`SET TRANSACTION ISOLATION LEVEL ${level}`);
				await transaction.unsafe("START TRANSACTION");
				return callback(transaction);
			}),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, connection => connection),
	};
}

/**
 * Open a read view on a connection of its own, as any long transaction on the server does: InnoDB then purges no
 * row deleted after it opened. Answers the function that closes it.
 */
async function holdPurge(dsn: string): Promise<() => Promise<void>> {
	const client = new SQL(dsn);
	const view = await client.reserve();
	// A consistent snapshot is a read view only at REPEATABLE READ.
	await view.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
	await view.unsafe("START TRANSACTION WITH CONSISTENT SNAPSHOT");
	return async () => {
		await view.unsafe("ROLLBACK");
		view.release();
		await client.close();
	};
}

// Rows deleted and not yet purged stay in the key, where InnoDB's estimate of a key range or prefix counts them and
// its estimate of the table's rows does not: in a small table MySQL may then read the whole table instead of the key.
// Each shape crowds one key the directory delete reads, at REPEATABLE READ, where a read locks what it reads.
for (const { shape, dead, live, rewritten, staged } of [
	{ shape: "deleted rows crowd its range", dead: 8, live: 0, rewritten: 0, staged: 0 },
	{ shape: "its live subagent sessions fill most of the table", dead: 0, live: 24, rewritten: 0, staged: 0 },
	{ shape: "a rewritten subagent session's deleted parts crowd its key", dead: 0, live: 0, rewritten: 200, staged: 0 },
	{
		shape: "a staging set's deleted parts crowd the session's staging range",
		dead: 0,
		live: 0,
		rewritten: 0,
		staged: 200,
	},
]) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a directory delete locks no other session's row or part while ${shape}, on mysql`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
			let gate: GatedClient | undefined;
			// The values of each lock of the rows under the directory.
			const locks: unknown[][] = [];
			const store = await db.open({
				claims: false,
				wrap: client => {
					const recording = afterStatements(atLevel(client, "REPEATABLE READ"), (query, values) => {
						if (/^SELECT path FROM .*substr\(.* FOR UPDATE$/.test(query)) locks.push(values);
					});
					// Held after the delete reads its references: its session and parts statements have all run.
					gate = gatedClient(recording, /^SELECT sha256, path FROM /);
					return gate.client;
				},
			});
			const deleted = Array.from({ length: dead }, (_unused, n) => `${STEM}/sub${n}.jsonl`);
			const kept = Array.from({ length: live }, (_unused, n) => `${STEM}/live${n}.jsonl`);
			const child = `${STEM}/rewritten.jsonl`;
			// A session just past the directory's key range, and one far from it.
			const others = [`${STEM}0.jsonl`, `/sessions/q/2026-12-05T00-00-00-002Z_${ID}.jsonl`];
			for (const file of [FILE, ...deleted, ...kept, ...(rewritten ? [child] : []), ...others]) {
				await store.writeText(file, transcript(ID, file));
				const writer = store.openWriter(file);
				// One part per append.
				for (let n = 0; n < (file === child ? rewritten : 1); n++) await writer.append(`tail ${n}\n`);
				await writer.close();
			}
			await store.drain();
			// A killed writer's staging set of the session, which the delete takes.
			const staging = (epoch: number, offsets: number): unknown[][] =>
				Array.from({ length: offsets }, (_unused, n) => [`${FILE}#staging-${epoch}-dead`, n]);
			for (const [path, offset] of staging(1796462400000, staged)) {
				await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, @2, 'old')`, [
					path,
					offset,
				]);
			}
			const release = await holdPurge(db.dsn);
			const probe = new SQL(db.dsn);
			try {
				for (const sub of deleted) await store.unlink(sub);
				// The rewrite deletes the parts of every earlier append.
				if (rewritten) await store.writeText(child, transcript(ID, child));
				await store.drain();
				if (staged) {
					await db.sql(`DELETE FROM ${db.table}_parts WHERE path = @1`, [`${FILE}#staging-1796462400000-dead`]);
					await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, 0, 'live')`, [
						`${FILE}#staging-1796462400001-dead`,
					]);
				}
				gate!.close();
				const deleting = store.deleteSessionWithArtifacts(FILE);
				let held: Record<string, boolean>;
				try {
					await gate!.paused();
					held = await heldRows(probe, db.table, [
						[db.table, FILE],
						...others.flatMap(path => rowAndParts(db.table, path)),
					]);
				} finally {
					gate!.open();
				}
				await deleting;
				console.log("DIRECTORY_LOCK_SCOPE", shape, JSON.stringify(held));
				// The delete holds its own session's row (the gate holds its transaction open), and no other session's.
				expect(held).toEqual({
					[`session ${FILE}`]: true,
					...Object.fromEntries(
						others.flatMap(path => [
							[`session ${path}`, false],
							[`_parts ${path}`, false],
						]),
					),
				});
			} finally {
				await release();
				await probe.close();
			}
			expect((await db.paths()).sort()).toEqual([...others].sort());
			expect(await db.sql(`SELECT DISTINCT path FROM ${db.table}_parts ORDER BY path`)).toEqual(
				[...others].sort().map(path => ({ path })),
			);
			// The lock names no path under the directory, whose range it reads: an `IN` list of each, past a few
			// thousand paths, outgrows the range optimizer's memory, and MySQL then reads the whole primary key.
			expect(locks.length).toBeGreaterThan(0);
			for (const values of locks) {
				expect(values).toContain(FILE);
				expect(values.filter(value => String(value).startsWith(`${STEM}/`) && value !== `${STEM}/`)).toEqual([]);
			}
		},
		60_000,
	);
}

// At READ COMMITTED the directory delete's lock takes no gap, so another client can create a session under the
// directory while the delete runs. The delete must then lock none of that session's parts: its writer, rewriting it,
// would wait for them while holding the session row the delete's check of a part reads, a deadlock.
it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
	"a directory delete at READ COMMITTED locks no part of a session created under it after its lock, and keeps it, on mysql",
	async () => {
		await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
		const late = `${STEM}/Late.jsonl`;
		const staged = `${STEM}/Unpublished.jsonl#staging-1796462400000-dead`;
		const creator = await db.open({ claims: false });
		let created: Promise<void> | undefined;
		const create = async (): Promise<void> => {
			await creator.writeText(late, transcript(ID, late));
			const writer = creator.openWriter(late);
			await writer.append("tail\n");
			await writer.close();
			await creator.drain();
		};
		let gate: GatedClient | undefined;
		const store = await db.open({
			claims: false,
			wrap: client => {
				// Right after the delete's lock of the rows under the directory, the other client creates `late`.
				const creating = afterStatements(atLevel(client, "READ COMMITTED"), async query => {
					if (created !== undefined || !/^SELECT path FROM .* OR \(.*substr\(.* FOR UPDATE$/.test(query)) return;
					created = create();
					await created;
				});
				// Held after the delete reads its references: its session and parts statements have all run.
				gate = gatedClient(creating, /^SELECT sha256, path FROM /);
				return gate.client;
			},
		});
		for (const file of [FILE, `${STEM}/sub.jsonl`]) {
			await store.writeText(file, transcript(ID, file));
			const writer = store.openWriter(file);
			await writer.append("tail\n");
			await writer.close();
		}
		await store.drain();
		// A killed first write's staged part under the directory, with no session row: the delete takes it.
		await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, 0, 'staged')`, [staged]);
		const probe = new SQL(db.dsn);
		try {
			gate!.close();
			const deleting = store.deleteSessionWithArtifacts(FILE);
			let held: Record<string, boolean>;
			try {
				await gate!.paused();
				held = await heldRows(probe, db.table, [[db.table, FILE], ...rowAndParts(db.table, late)]);
			} finally {
				gate!.open();
			}
			await deleting;
			console.log("DIRECTORY_LATE_SESSION", JSON.stringify(held));
			expect(created).toBeDefined();
			// The delete holds its own session's row (the control), and neither the row nor the parts of `late`.
			expect(held).toEqual({ [`session ${FILE}`]: true, [`session ${late}`]: false, [`_parts ${late}`]: false });
		} finally {
			await probe.close();
		}
		expect(await db.paths()).toEqual([late]);
		expect(await db.sql(`SELECT DISTINCT path FROM ${db.table}_parts ORDER BY path`)).toEqual([{ path: late }]);
		expect((await db.row(late))?.content).toBe(`${transcript(ID, late)}tail\n`);
	},
	60_000,
);

// The blobs only the deleted sessions named go in the delete's transaction. One `DELETE` of 24 hashes in a store of 25
// blobs read the whole blob table on MySQL, and held the blob another session names until the delete committed.
it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
	"a directory delete locks no blob another session names while it deletes the blobs only its sessions named, on mysql",
	async () => {
		await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
		const other = "/sessions/q/2026-12-05T00-00-00-002Z_01a1f600-0000-7000-8000-00000000000a.jsonl";
		const images = Array.from({ length: 24 }, (_unused, n) => Buffer.from(`subagent image ${n}\n`));
		const hashes = images.map(image => new Bun.SHA256().update(image).digest("hex"));
		const keptImage = Buffer.from("another session's image\n");
		const kept = new Bun.SHA256().update(keptImage).digest("hex");
		const probe = new SQL(db.dsn);
		const locked = async (hash: string): Promise<boolean> => {
			try {
				await probe.transaction(transaction =>
					transaction.unsafe(`SELECT sha256 FROM ${db.table}_blobs WHERE sha256 = ? FOR UPDATE NOWAIT`, [hash]),
				);
				return false;
			} catch (error) {
				if (!/NOWAIT is set/.test(String(error))) throw error;
				return true;
			}
		};
		// After each blob delete of the directory delete: whether it holds the first blob that statement deleted
		// (the control) and the blob only the other session names.
		const probes: Array<{ deleted: boolean; kept: boolean }> = [];
		let deleting = false;
		const store = await db.open({
			claims: false,
			wrap: client =>
				afterStatements(atLevel(client, "REPEATABLE READ"), async (query, values) => {
					if (!deleting || !/^DELETE FROM \S+_blobs WHERE /.test(query)) return;
					probes.push({ deleted: await locked(String(values[0])), kept: await locked(kept) });
				}),
		});
		try {
			for (const [n, image] of images.entries()) store.blobTier.store(hashes[n]!, image, "image/png");
			store.blobTier.store(kept, keptImage, "image/png");
			await store.drain();
			// The session and its subagent session name the 24 blobs between them; the other session names the 25th.
			const naming = (names: string[]): string => names.map(hash => `blob:sha256:${hash}`).join(" ");
			await store.writeText(FILE, transcript(ID, naming(hashes.slice(0, 12))));
			await store.writeText(`${STEM}/sub.jsonl`, transcript(ID, naming(hashes.slice(12))));
			await store.writeText(other, transcript(ID, naming([kept])));
			await store.drain();
			deleting = true;
			await store.deleteSessionWithArtifacts(FILE);
		} finally {
			await probe.close();
		}
		console.log(
			"DIRECTORY_BLOB_LOCKS",
			JSON.stringify({ statements: probes.length, probes: [...new Set(probes.map(p => JSON.stringify(p)))] }),
		);
		expect(probes.length).toBeGreaterThan(0);
		expect(probes.filter(({ deleted, kept }) => !deleted || kept)).toEqual([]);
		expect((await db.sql(`SELECT sha256 FROM ${db.table}_blobs`)).map(row => String(row.sha256))).toEqual([kept]);
	},
	60_000,
);

// At REPEATABLE READ the delete's first read without a lock fixes its snapshot. A first write of a session under the
// directory that committed its staging set before the delete's cleanup of the parts with no session row must lose
// that set, as it did to the one `DELETE` of the range, which ran after the rows under the directory and their parts
// went: else the write's swap, after the delete, brings the session back under a deleted directory.
const STAGED_SCHEDULES = [
	{
		when: "right after its lock of the session rows",
		after: (query: string, _values: unknown[] | undefined): boolean =>
			/^SELECT path FROM \S+(?: FORCE INDEX \(PRIMARY\))? WHERE .* FOR UPDATE$/.test(query),
	},
	{
		when: "right after it deletes a subagent session's parts",
		after: (query: string, values: unknown[] | undefined): boolean =>
			/^DELETE (?:p )?FROM \S+_parts (?:AS p FORCE INDEX \(PRIMARY\) )?WHERE (?:p\.)?path = /.test(query) &&
			values?.[0] === `${STEM}/sub.jsonl`,
	},
] as const;

for (const { when, after } of STAGED_SCHEDULES) {
	it.skipIf(!process.env.OMP_TEST_SQL_MYSQL_URL)(
		`a directory delete at REPEATABLE READ takes a staging set committed ${when}, on mysql`,
		async () => {
			await using db = await openLeaseDb("mysql", process.env.OMP_TEST_SQL_MYSQL_URL ?? "");
			const late = `${STEM}/Late.jsonl`;
			const boundary = `${STEM}/M-boundary.jsonl#staging-1796462400000-dead`;
			const staged = Promise.withResolvers<string>();
			const proceed = Promise.withResolvers<void>();
			// The other client's first write of `late` holds after the transaction that commits its staging set.
			const writing = await db.open({
				claims: false,
				wrap: client => ({
					options: client.options,
					unsafe: (query, values) => client.unsafe(query, values),
					transaction: async callback => {
						let stagingPath: string | undefined;
						const result = await client.transaction(transaction =>
							callback({
								async unsafe(query, values) {
									const path = values?.[0];
									if (/^INSERT INTO \S+_parts /.test(query) && String(path).startsWith(`${late}#staging-`))
										stagingPath = String(path);
									return transaction.unsafe(query, values);
								},
							}),
						);
						if (stagingPath) {
							staged.resolve(stagingPath);
							await proceed.promise;
						}
						return result;
					},
					end: () => client.end?.() ?? Promise.resolve(),
					...reserveWrapped(client, connection => connection),
				}),
			});
			let write: Promise<string> | undefined;
			let stagedAtCleanup = 0;
			let stagingPath = "";
			let deleting = false;
			let stagedAt = "";
			// During the delete, once: the other client's write of `late`, held after it commits its staging set.
			const stage = async (at: string): Promise<void> => {
				if (!deleting || write !== undefined) return;
				stagedAt = at;
				write = writing.writeLinesAtomic(late, transcript(ID, late).split(/(?<=\n)/)).then(
					() => "committed",
					(error: unknown) => String(error),
				);
				stagingPath = await Promise.race([
					staged.promise,
					write.then(outcome => {
						throw new Error(`the write ended before its staging set held: ${outcome}`);
					}),
				]);
				stagedAtCleanup = (await db.sql(`SELECT path FROM ${db.table}_parts WHERE path = @1`, [stagingPath]))
					.length;
			};
			const store = await db.open({
				claims: false,
				wrap: client => {
					const rr = atLevel(client, "REPEATABLE READ");
					return {
						...rr,
						// The other client commits `late`'s staging set at the schedule's statement; at c0944ab1, which
						// deletes the subagent session's parts in one statement with its row, right before the one
						// `DELETE` of the parts with no session row.
						transaction: callback =>
							rr.transaction(transaction =>
								callback({
									async unsafe(query, values) {
										if (/^DELETE p FROM \S+_parts AS p LEFT JOIN .*substr\(/.test(query))
											await stage(`before ${query.slice(0, 30)}`);
										const result = await transaction.unsafe(query, values);
										if (after(query, values)) await stage(`after ${query.slice(0, 30)}`);
										return result;
									},
								}),
							),
					};
				},
			});
			// A subagent session with parts, which the delete deletes before its cleanup.
			for (const file of [FILE, `${STEM}/sub.jsonl`]) {
				await store.writeText(file, transcript(ID, file));
				const writer = store.openWriter(file);
				await writer.append("tail\n");
				await writer.close();
			}
			await store.drain();
			// A killed writer's part between `late` and the subagent session: the gap that the delete of the
			// subagent's parts locks ends there, so `late`'s staging insert does not wait for that gap.
			await db.sql(`INSERT INTO ${db.table}_parts (path, start_offset, content) VALUES (@1, 0, 'dead writer')`, [
				boundary,
			]);
			deleting = true;
			try {
				await store.deleteSessionWithArtifacts(FILE);
			} finally {
				proceed.resolve();
			}
			const outcome = await write;
			console.log("DIRECTORY_STAGED_RACE", JSON.stringify({ when, stagedAt, stagedAtCleanup, outcome }));
			expect(stagedAtCleanup).toBeGreaterThan(0);
			// The delete took the staging set, so the write's swap finds it gone and fails; `late` never appears.
			expect(outcome).toContain("SessionWriteConflictError");
			expect(await db.paths()).toEqual([]);
			expect(await db.sql(`SELECT DISTINCT path FROM ${db.table}_parts`)).toEqual([]);
		},
		60_000,
	);
}
