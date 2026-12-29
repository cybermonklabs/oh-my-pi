/**
 * The sequential scans of the store's tables a start's statements planned,
 * split at the turn, and checked against the server's own count.
 *
 * The proxy hands each statement it saw to a {@link ScanPlanner}; after the
 * start, {@link ScanPlanner.plan} plans each distinct statement once and
 * multiplies its plan's scans by its runs in each phase. A plan made once can
 * disagree with what the server ran: a run whose values give another plan, a
 * scan repeated inside a loop or a subplan. So {@link compareSeqScans} adds
 * the planned scans of both phases per table and compares the sum with the
 * server's `seq_scan` delta over the start (`pg_stat_user_tables`), the number
 * a check uses. Even a matching sum does not prove the split: errors in the two
 * phases can cancel (planned 0 / 4 where the server ran 3 / 1). So a phase
 * shows a number only for a table the server did not scan (delta 0) whose
 * statements were all planned and whose planned sum is 0; every other table
 * reads "not measured" in each phase, and the comparison keeps the planned
 * sum, the server's delta and, on a mismatch, the statements planned.
 */
import { connect, type Measured, NOT_MEASURED } from "./common";
import type { StatementRecord } from "./proxy";

const STORE_TABLE_SOURCE = String.raw`\bomp_session_(?:files(?:_parts|_blobs|_refs|_ids)?|leases)\b`;
const STORE_TABLE = new RegExp(STORE_TABLE_SOURCE);
/** A statement the planner can `EXPLAIN`: one DML or query statement. */
const EXPLAINABLE = /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b/i;
/** Most distinct statement texts planned; the runs of any later one count as not planned. */
const MAX_PLANNED_STATEMENTS = 2000;
/** Most statements a table's check lists. */
const MAX_CHECK_STATEMENTS = 20;

/** The store tables `sql` names. */
function tablesNamed(sql: string): string[] {
	return [...new Set(sql.match(new RegExp(STORE_TABLE_SOURCE, "g")) ?? [])];
}

interface PlannedStatement {
	params: (string | null)[];
	/** The parameter type OIDs of the client's Parse message (0: left to the server). */
	paramTypes: number[];
	executions: [number, number];
	tables: string[];
}

/** One distinct statement, as planned after the start. */
export interface StatementPlan {
	sql: string;
	/** Its runs up to the turn and during it. */
	executions: [number, number];
	/** The store tables its text names. */
	tables: string[];
	/** The sequential scans one run of its plan makes, by table; "failed" when no plan was had. */
	scansPerRun: Record<string, number> | "failed";
	/** Planned by its generic plan (a value was binary, or the plan with its values failed). */
	generic: boolean;
	/** The plan's scan lines and its `Workers Planned` line. */
	plan: string[];
	error?: string;
}

export interface PlannedScans {
	statements: StatementPlan[];
	/** Runs of statements past {@link MAX_PLANNED_STATEMENTS} distinct texts, by the store tables their text names. */
	unplannedRuns: Record<string, number>;
	unplannedTotal: number;
}

/** A table's planned scans of both phases against the server's delta. */
export interface TableScanCheck {
	/** Planned scans of both phases together; "unknown" when a statement naming the table was not planned. */
	planned: number | "unknown";
	/** The server's `seq_scan` delta over the start; "not measured" when it gave no row for the table. */
	server: Measured;
	/** The two are the same number. With a delta of 0, only then does each phase show its 0. */
	match: boolean;
	/** For an unknown sum: the statements naming the table that had no plan, and the runs no plan covers. */
	unknownBecause?: { explainFailed: number; executionsNotExplained: number };
	/**
	 * When the table does not match: each statement naming it or whose plan
	 * scans it, its runs by phase and the scans of the table its plan makes per
	 * run ("failed" when it had no plan).
	 */
	statements?: Array<{ sql: string; executions: [number, number]; scansPerRun: number | "failed" }>;
}

/** How the planned sequential scans were found, and their check against the server. */
export interface SeqScanPlans {
	/** Distinct statements planned. */
	statements: number;
	/** Statements no plan was had for (a few in `failedSamples`). */
	explainFailed: number;
	/** Runs no plan covers: those of `explainFailed` statements and those past the cap of distinct statements. */
	executionsNotExplained: number;
	/** Statements planned by their generic plan. */
	generic: number;
	failedSamples: Array<{ sql: string; error: string }>;
	/** The first statements whose plan scans a store table: the plan's scan lines and the runs in each phase. */
	scanning: Array<{ sql: string; executions: [number, number]; plan: string[] }>;
	/** Per table, the planned sum against the server's delta (see {@link TableScanCheck}). */
	check: Record<string, TableScanCheck>;
}

function literal(value: string | null | undefined): string {
	return value === null || value === undefined ? "NULL" : `'${value.replaceAll("'", "''")}'`;
}

/**
 * The sequential scans of an `EXPLAIN` output by table. `pg_stat_user_tables`
 * counts a parallel scan once in each process that runs it, so a `Parallel Seq
 * Scan` counts 1 (the leader) plus the workers its `Gather` planned.
 */
function seqScansOf(rows: Array<Record<string, string>>): { scans: Record<string, number>; lines: string[] } {
	const scans: Record<string, number> = {};
	const lines: string[] = [];
	let workers = 0;
	for (const row of rows) {
		const line = row["QUERY PLAN"] ?? String(Object.values(row)[0]);
		const planned = /Workers Planned: (\d+)/.exec(line);
		if (planned) {
			workers = Number(planned[1]);
			lines.push(line.trim());
			continue;
		}
		const match = /(Parallel )?Seq Scan on (?:"?public"?\.)?"?(\w+)"?/.exec(line);
		if (!match) continue;
		scans[match[2]] = (scans[match[2]] ?? 0) + (match[1] ? 1 + workers : 1);
		lines.push(line.trim());
	}
	return { scans, lines };
}

/** Collects the statements a start ran on the store's tables, then plans each distinct one. */
export class ScanPlanner {
	readonly #statements = new Map<string, PlannedStatement>();
	readonly #unplannedRuns: Record<string, number> = {};
	#unplannedTotal = 0;

	/** Note one run of a statement the proxy saw. */
	add(statement: Pick<StatementRecord, "sql" | "params" | "paramTypes" | "phase">): void {
		if (!EXPLAINABLE.test(statement.sql) || !STORE_TABLE.test(statement.sql)) return;
		let entry = this.#statements.get(statement.sql);
		if (!entry && this.#statements.size < MAX_PLANNED_STATEMENTS) {
			entry = {
				params: statement.params,
				paramTypes: statement.paramTypes,
				executions: [0, 0],
				tables: tablesNamed(statement.sql),
			};
			this.#statements.set(statement.sql, entry);
		}
		if (entry) {
			entry.executions[statement.phase]++;
			return;
		}
		this.#unplannedTotal++;
		for (const table of tablesNamed(statement.sql)) {
			this.#unplannedRuns[table] = (this.#unplannedRuns[table] ?? 0) + 1;
		}
	}

	/**
	 * Plan each distinct statement on `dsn`, after the start (a plan does not
	 * run). It is prepared with the parameter types its client's Parse gave
	 * (`unknown` where it left one to the server, so the server infers it as it
	 * did then) and planned by `EXPLAIN EXECUTE` with the values of its first run
	 * (a custom plan, as the server makes for a statement's first runs), or,
	 * when a value was sent in binary or that plan fails, by its generic plan
	 * (`plan_cache_mode = force_generic_plan`, every value NULL).
	 */
	async plan(dsn: string): Promise<PlannedScans> {
		const statements: StatementPlan[] = [];
		const typeNames = new Map<number, string>([[0, "unknown"]]);
		// One connection (`max: 1`), so a statement's PREPARE, EXPLAIN EXECUTE and DEALLOCATE share it.
		const client = connect(dsn);
		const typeName = async (oid: number): Promise<string> => {
			let name = typeNames.get(oid);
			if (name === undefined) {
				const [row] = (await client.unsafe("SELECT format_type($1::oid, NULL) AS name", [oid])) as Array<{
					name: string;
				}>;
				name = row.name;
				typeNames.set(oid, name);
			}
			return name;
		};
		try {
			let index = 0;
			for (const [sql, entry] of this.#statements) {
				const name = `harness_plan_${index++}`;
				const planned: StatementPlan = {
					sql: sql.slice(0, 300),
					executions: entry.executions,
					tables: entry.tables,
					scansPerRun: "failed",
					generic: false,
					plan: [],
				};
				statements.push(planned);
				try {
					if (/;\s*\S/.test(sql)) throw new Error("more than one statement");
					const count = Math.max(
						entry.paramTypes.length,
						entry.params.length,
						...[...sql.matchAll(/\$(\d+)/g)].map(match => Number(match[1])),
					);
					let result: ReturnType<typeof seqScansOf>;
					if (count === 0) {
						result = seqScansOf(await client.unsafe(`EXPLAIN ${sql}`));
					} else {
						const types: string[] = [];
						for (let i = 0; i < count; i++) types.push(await typeName(entry.paramTypes[i] ?? 0));
						await client.unsafe(`PREPARE ${name} (${types.join(", ")}) AS ${sql}`);
						try {
							const binary = entry.params.some(value => value?.startsWith("<binary "));
							let custom: ReturnType<typeof seqScansOf> | undefined;
							if (!binary) {
								const values = Array.from({ length: count }, (_, i) => literal(entry.params[i]));
								custom = await client
									.unsafe(`EXPLAIN EXECUTE ${name} (${values.join(", ")})`)
									.then(seqScansOf, () => undefined);
							}
							if (custom) result = custom;
							else {
								await client.unsafe("SET plan_cache_mode = force_generic_plan");
								try {
									result = seqScansOf(
										await client.unsafe(`EXPLAIN EXECUTE ${name} (${Array(count).fill("NULL").join(", ")})`),
									);
								} finally {
									await client.unsafe("RESET plan_cache_mode");
								}
								planned.generic = true;
							}
						} finally {
							await client.unsafe(`DEALLOCATE ${name}`);
						}
					}
					planned.scansPerRun = result.scans;
					planned.plan = result.lines;
				} catch (err) {
					planned.error = (err as Error).message;
				}
			}
		} finally {
			await client.close();
		}
		return { statements, unplannedRuns: this.#unplannedRuns, unplannedTotal: this.#unplannedTotal };
	}
}

/**
 * The planned scans of each phase by table, checked against `server` (the
 * `seq_scan` delta of each table over the start): a table whose statements
 * were all planned, whose planned sum over both phases equals its delta, and
 * whose delta is 0 shows 0 in each phase; every other table reads "not
 * measured" in each phase, and `check` keeps the whole-start comparison.
 */
export function compareSeqScans(
	planned: PlannedScans,
	server: Record<string, number>,
): { perPhase: [Record<string, Measured>, Record<string, Measured>]; seqScanPlans: SeqScanPlans } {
	const failed = planned.statements.filter(statement => statement.scansPerRun === "failed");
	const seqScanPlans: SeqScanPlans = {
		statements: planned.statements.length,
		explainFailed: failed.length,
		executionsNotExplained:
			planned.unplannedTotal +
			failed.reduce((sum, statement) => sum + statement.executions[0] + statement.executions[1], 0),
		generic: planned.statements.filter(statement => statement.generic).length,
		failedSamples: failed.slice(0, 5).map(statement => ({ sql: statement.sql, error: statement.error ?? "no plan" })),
		scanning: planned.statements
			.filter(
				statement =>
					statement.scansPerRun !== "failed" &&
					Object.keys(statement.scansPerRun).some(table => STORE_TABLE.test(table)),
			)
			.slice(0, 10)
			.map(statement => ({ sql: statement.sql, executions: statement.executions, plan: statement.plan })),
		check: {},
	};
	const tables = new Set(Object.keys(server));
	for (const statement of planned.statements) {
		if (statement.scansPerRun !== "failed") for (const table of Object.keys(statement.scansPerRun)) tables.add(table);
		else for (const table of statement.tables) tables.add(table);
	}
	for (const table of Object.keys(planned.unplannedRuns)) tables.add(table);

	const perPhase: [Record<string, Measured>, Record<string, Measured>] = [{}, {}];
	for (const table of [...tables].sort()) {
		const sums: [number, number] = [0, 0];
		let explainFailed = 0;
		let executionsNotExplained = planned.unplannedRuns[table] ?? 0;
		const concerned: NonNullable<TableScanCheck["statements"]> = [];
		for (const statement of planned.statements) {
			if (statement.scansPerRun === "failed") {
				if (!statement.tables.includes(table)) continue;
				explainFailed++;
				executionsNotExplained += statement.executions[0] + statement.executions[1];
				concerned.push({ sql: statement.sql, executions: statement.executions, scansPerRun: "failed" });
				continue;
			}
			const perRun = statement.scansPerRun[table] ?? 0;
			sums[0] += perRun * statement.executions[0];
			sums[1] += perRun * statement.executions[1];
			if (perRun > 0 || statement.tables.includes(table)) {
				concerned.push({ sql: statement.sql, executions: statement.executions, scansPerRun: perRun });
			}
		}
		const unknown = explainFailed > 0 || executionsNotExplained > 0;
		const serverCount: Measured = table in server ? server[table] : NOT_MEASURED;
		const match = !unknown && serverCount !== NOT_MEASURED && sums[0] + sums[1] === serverCount;
		// A positive delta cannot be split between the phases from plans made once: errors can cancel across them.
		const shown = match && serverCount === 0;
		perPhase[0][table] = shown ? sums[0] : NOT_MEASURED;
		perPhase[1][table] = shown ? sums[1] : NOT_MEASURED;
		const check: TableScanCheck = { planned: unknown ? "unknown" : sums[0] + sums[1], server: serverCount, match };
		if (unknown) check.unknownBecause = { explainFailed, executionsNotExplained };
		if (!match) check.statements = concerned.slice(0, MAX_CHECK_STATEMENTS);
		seqScanPlans.check[table] = check;
	}
	return { perPhase, seqScanPlans };
}
