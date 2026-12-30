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
// MySQL picks a covering primary-key scan of a tiny table over the directory range; these rows,
// outside the deleted key range, keep the range the cheaper plan.
const UNRELATED = Array.from({ length: 100 }, (_unused, n) => {
	const id = `01a1f601-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
	return { id, path: `/sessions/unrelated/2026-12-05T00-00-00-001Z_${id}.jsonl` };
});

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
				for (const { id, path } of UNRELATED) await store.writeText(path, transcript(id, `blob:sha256:${hash}`));
				const survivors = [...BESIDE, ...UNRELATED.map(({ path }) => path)].sort();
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
				expect((await db.paths()).sort()).toEqual(survivors);
				for (const suffix of ["_parts", "_refs", "_ids"]) {
					const paths = (await db.sql(`SELECT DISTINCT path FROM ${db.table}${suffix}`))
						.map(row => String(row.path))
						.sort();
					expect(paths).toEqual(survivors);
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
