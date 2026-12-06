/**
 * The planned sequential scans of the session store harness never show a
 * number the server's own count contradicts: per table, the planned scans of
 * both phases must add up to the server's `seq_scan` delta over the start, or
 * the table reads "not measured" in each phase and the check keeps why.
 *
 * The cases on a server run only when `OMP_TEST_SQL_POSTGRES_ADMIN_URL` names a
 * PostgreSQL on this machine with a login that may create databases; they make
 * one database of their own and drop it.
 */
import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import {
	assertSafeDsn,
	connect,
	createDatabaseStatement,
	databaseDsn,
	dropHarnessDatabase,
	FIXTURE_TABLE,
	NOT_MEASURED,
} from "../scripts/session-store-harness/common";
import { startCountingProxy } from "../scripts/session-store-harness/proxy";
import { compareSeqScans, type PlannedScans, ScanPlanner } from "../scripts/session-store-harness/seq-scans";
import { awaitBackendsGone, readScans } from "../scripts/session-store-harness/start";

const ADMIN_URL = process.env.OMP_TEST_SQL_POSTGRES_ADMIN_URL;

function planned(statements: PlannedScans["statements"], unplannedRuns: Record<string, number> = {}): PlannedScans {
	return {
		statements,
		unplannedRuns,
		unplannedTotal: Object.values(unplannedRuns).reduce((sum, runs) => sum + runs, 0),
	};
}

describe("session store harness: planned scans against the server's count", () => {
	const filesRead = `SELECT path FROM "public".omp_session_files WHERE byte_len IS NULL`;
	const leaseRead = `SELECT holder FROM "public".omp_session_leases WHERE holder = $1`;
	const plan = (sql: string, executions: [number, number], scansPerRun: Record<string, number> | "failed") => ({
		sql,
		executions,
		tables: [sql.includes("omp_session_leases") ? "omp_session_leases" : "omp_session_files"],
		scansPerRun,
		generic: false,
		plan: [],
	});

	it("keeps each phase's numbers for a table whose planned sum equals the server's delta", () => {
		const { perPhase, seqScanPlans } = compareSeqScans(
			planned([plan(leaseRead, [1, 3], { omp_session_leases: 1 })]),
			{
				omp_session_leases: 4,
			},
		);
		expect(perPhase[0].omp_session_leases).toBe(1);
		expect(perPhase[1].omp_session_leases).toBe(3);
		expect(seqScanPlans.check.omp_session_leases).toEqual({ planned: 4, server: 4, match: true });
	});

	it("reads not measured, and keeps the sum, the delta and the statements, where they differ", () => {
		const { perPhase, seqScanPlans } = compareSeqScans(planned([plan(filesRead, [1, 2], { omp_session_files: 1 })]), {
			omp_session_files: 7,
		});
		expect(perPhase[0].omp_session_files).toBe(NOT_MEASURED);
		expect(perPhase[1].omp_session_files).toBe(NOT_MEASURED);
		expect(seqScanPlans.check.omp_session_files).toEqual({
			planned: 3,
			server: 7,
			match: false,
			statements: [{ sql: filesRead, executions: [1, 2], scansPerRun: 1 }],
		});
	});

	it("reads not measured where a statement naming the table had no plan or runs were left unplanned", () => {
		const failed = compareSeqScans(
			planned([plan(filesRead, [0, 1], "failed"), plan(leaseRead, [1, 0], { omp_session_leases: 1 })]),
			{ omp_session_files: 0, omp_session_leases: 1 },
		);
		expect(failed.perPhase[1].omp_session_files).toBe(NOT_MEASURED);
		expect(failed.seqScanPlans.check.omp_session_files).toMatchObject({
			planned: "unknown",
			server: 0,
			match: false,
			unknownBecause: { explainFailed: 1, executionsNotExplained: 1 },
		});
		expect(failed.perPhase[0].omp_session_leases).toBe(1);

		const unplanned = compareSeqScans(planned([], { omp_session_files: 2 }), { omp_session_files: 0 });
		expect(unplanned.perPhase[0].omp_session_files).toBe(NOT_MEASURED);
		expect(unplanned.seqScanPlans.check.omp_session_files.unknownBecause).toEqual({
			explainFailed: 0,
			executionsNotExplained: 2,
		});
	});

	it("reads not measured for a planned table the server gave no count for", () => {
		const { perPhase, seqScanPlans } = compareSeqScans(
			planned([plan(leaseRead, [1, 0], { omp_session_leases: 1 })]),
			{},
		);
		expect(perPhase[0].omp_session_leases).toBe(NOT_MEASURED);
		expect(seqScanPlans.check.omp_session_leases).toMatchObject({ planned: 1, server: NOT_MEASURED, match: false });
	});

	it.skipIf(!ADMIN_URL)(
		"on a server: a statement planned with its first, selective values against later broad runs reads not measured",
		async () => {
			const admin = assertSafeDsn(ADMIN_URL as string, "OMP_TEST_SQL_POSTGRES_ADMIN_URL");
			const name = `omp_harness_scan_test_${crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0")}`;
			const adminClient = connect(admin.href);
			try {
				await adminClient.unsafe(createDatabaseStatement(name));
				const dsn = databaseDsn(admin, name);
				const setup = connect(dsn);
				try {
					// The harness's marker first: its drop refuses a database without it.
					await setup.unsafe(`CREATE TABLE ${FIXTURE_TABLE} (key TEXT PRIMARY KEY, value JSONB NOT NULL)`);
					await setup.unsafe(
						"CREATE TABLE public.omp_session_files (path TEXT PRIMARY KEY, byte_len BIGINT NOT NULL)",
					);
					await setup.unsafe(
						'CREATE INDEX omp_session_files_cpath ON public.omp_session_files (path COLLATE "C")',
					);
					await setup.unsafe(
						"INSERT INTO public.omp_session_files SELECT '/s/--d' || (i % 50) || '--/' || lpad(i::text, 6, '0') || '.jsonl', i FROM generate_series(1, 20000) i",
					);
					await setup.unsafe(
						"CREATE TABLE public.omp_session_leases (session_id TEXT PRIMARY KEY, holder TEXT NOT NULL)",
					);
					await setup.unsafe("INSERT INTO public.omp_session_leases VALUES ('a', 'h1'), ('b', 'h2'), ('c', 'h3')");
					await setup.unsafe("ANALYZE");
				} finally {
					await setup.close();
				}
				await awaitBackendsGone(admin.href, name);
				const before = await readScans(dsn);

				const planner = new ScanPlanner();
				const proxy = await startCountingProxy({
					upstreamHost: admin.hostname === "localhost" ? "127.0.0.1" : admin.hostname,
					upstreamPort: Number(admin.port || 5432),
					keepStatements: 0,
					onStatement: statement => planner.add(statement),
				});
				const proxied = new URL(dsn);
				proxied.hostname = "127.0.0.1";
				proxied.port = String(proxy.port);
				// The reviewer's case: one selective value first, then broad ones. The plan of the first values is an
				// index scan; the broad runs scan the table.
				const broad = `SELECT count(*) AS n FROM "public".omp_session_files WHERE path COLLATE "C" >= $1`;
				const client = new SQL(proxied.href, { max: 1 });
				try {
					await client.unsafe(broad, ["zzzz"]);
					await client.unsafe(leaseRead, ["h1"]);
					proxy.markTurn();
					for (let i = 0; i < 7; i++) await client.unsafe(broad, [""]);
					await client.unsafe(leaseRead, ["h2"]);
				} finally {
					await client.close();
					await proxy.close();
				}
				await awaitBackendsGone(admin.href, name);
				const after = await readScans(dsn);
				const server = Object.fromEntries(
					["omp_session_files", "omp_session_leases"].map(table => [
						table,
						after.tables[table].seq_scan - (before.tables[table]?.seq_scan ?? 0),
					]),
				);
				const { perPhase, seqScanPlans } = compareSeqScans(await planner.plan(dsn), server);

				expect(server.omp_session_files).toBeGreaterThan(0);
				expect(perPhase[0].omp_session_files).toBe(NOT_MEASURED);
				expect(perPhase[1].omp_session_files).toBe(NOT_MEASURED);
				expect(seqScanPlans.check.omp_session_files).toMatchObject({
					planned: 0,
					server: server.omp_session_files,
					match: false,
				});
				expect(seqScanPlans.check.omp_session_files.statements).toContainEqual({
					sql: broad,
					executions: [1, 7],
					scansPerRun: 0,
				});
				// Each run of the lease read scans its small table, as planned: its numbers stand.
				expect(server.omp_session_leases).toBe(2);
				expect(perPhase[0].omp_session_leases).toBe(1);
				expect(perPhase[1].omp_session_leases).toBe(1);
				expect(seqScanPlans.check.omp_session_leases).toEqual({ planned: 2, server: 2, match: true });
			} finally {
				try {
					await dropHarnessDatabase(admin, adminClient, name);
				} finally {
					await adminClient.close();
				}
			}
		},
		120_000,
	);
});
