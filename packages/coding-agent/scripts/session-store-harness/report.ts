/**
 * Turn the JSON lines of a base run and a head run (one line per start, as
 * `start` and `run` print them) into Markdown: a summary table of every case,
 * then one table per case with base and head side by side.
 *
 * A count with no source reads "not measured", never 0. Statement classes
 * come from the server log when the start read it, else from the proxy's
 * classes, which count the same statements (the statement count of each says
 * which source a start had).
 *
 * Each start is also split at its turn (the first model request): a table of
 * every case with one row per phase, and the same counts by phase in each
 * case's table. A line written before the split existed reads "not measured"
 * there.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Area, PhaseName, RowOwner, StatementClass, StatementPhase, StatementSummary } from "./classify";
import { NOT_MEASURED } from "./common";
import type { MemorySummary, PhaseCounts, StartResult } from "./start";

type Cell = string | number | boolean | undefined;

interface Metric {
	label: string;
	value: (result: StartResult) => Cell;
}

function readResults(file: string): Map<string, StartResult> {
	const byCase = new Map<string, StartResult>();
	for (const line of fs.readFileSync(file, "utf8").split("\n")) {
		if (!line.trim().startsWith("{")) continue;
		const result = JSON.parse(line) as StartResult;
		byCase.set(result.case, result);
	}
	return byCase;
}

/** The statement classes of a start: the server log's when it was read, else the proxy's. */
function statements(result: StartResult): StatementSummary {
	return result.statementLog === NOT_MEASURED ? result.proxyStatements : result.statementLog;
}

/** A value from the memory counters, or "not measured" when the start wrote none. */
function memory(pick: (summary: MemorySummary) => Cell): (result: StartResult) => Cell {
	return result => (result.memory === NOT_MEASURED ? NOT_MEASURED : pick(result.memory));
}

const statementClass = (kind: StatementClass) => (result: StartResult) => statements(result).byClass[kind] ?? 0;
const scan = (table: string, key: keyof StartResult["scans"][string]) => (result: StartResult) =>
	result.scans[table]?.[key] ?? NOT_MEASURED;
const index = (name: string) => (result: StartResult) => result.indexes[name]?.idx_scan ?? NOT_MEASURED;
const rows = (owner: RowOwner) => (result: StartResult) => result.sessionRows.total[owner];

const PHASE_LABELS: Record<PhaseName, string> = { upToTurn: "up to the turn", duringTurn: "during the turn" };

/** The counts of `phase`, or undefined when the line has no split or the start had no turn to split at. */
function phaseOf(result: StartResult, phase: PhaseName): PhaseCounts | undefined {
	if (!result.phases || (phase === "duringTurn" && !result.turn?.started)) return undefined;
	return result.phases[phase];
}

function statementPhase(result: StartResult, phase: PhaseName): StatementPhase | undefined {
	if (!phaseOf(result, phase)) return undefined;
	return statements(result).phases?.[phase];
}

/** Tables whose planned sequential scans the case tables show, beside the server's delta. */
const SCAN_TABLES = ["omp_session_files", "omp_session_files_parts", "omp_session_files_ids", "omp_session_leases"];

/**
 * A table's planned sequential scans in `phase`: a number only where the
 * planned scans of both phases matched the server's delta and that delta is 0
 * (a positive delta is never split between the phases); "not measured"
 * otherwise. The rule is applied here too, so a line written by an earlier
 * harness, whose phases kept numbers on a match alone, reads the same way.
 */
function plannedScans(result: StartResult, phase: PhaseName, table: string): Cell {
	const counts = phaseOf(result, phase);
	const check = result.seqScanPlans?.check?.[table];
	if (!counts || !check?.match || check.server !== 0) return NOT_MEASURED;
	return counts.plannedSeqScans[table] ?? NOT_MEASURED;
}

/** The server's `seq_scan` delta of `table` over the whole start: the number a check uses. */
const serverScans = (table: string) => (result: StartResult) => result.scans[table]?.seq_scan ?? NOT_MEASURED;

/** Whether the planned scans of both phases added up to the server's delta for `table`, and if not, the two. */
const scanMatch = (table: string) => (result: StartResult) => {
	const check = result.seqScanPlans?.check?.[table];
	if (!check) return NOT_MEASURED;
	if (check.match) return "yes";
	return check.planned === "unknown"
		? `unknown: not all planned (server ${check.server})`
		: `no: planned ${check.planned}, server ${check.server}`;
};

interface PhaseMetric extends Metric {
	/** The column heading in the table of every case by phase. */
	short: string;
}

/** The counts of one phase: rows and part or slice reads by area, id-table reads, scans, whole loads, root walks. */
function phaseMetrics(phase: PhaseName): PhaseMetric[] {
	const rowsIn = (area: Area) => (result: StartResult) => phaseOf(result, phase)?.rows.total[area] ?? NOT_MEASURED;
	const partsIn = (area: Area) => (result: StartResult) =>
		statementPhase(result, phase)?.partReadsByArea[area] ?? NOT_MEASURED;
	const classes =
		(...kinds: StatementClass[]) =>
		(result: StartResult): Cell => {
			const counts = statementPhase(result, phase);
			return counts ? kinds.reduce((sum, kind) => sum + (counts.byClass[kind] ?? 0), 0) : NOT_MEASURED;
		};
	const metrics: Array<{ short: string; label: string; value: (result: StartResult) => Cell }> = [
		{ short: "rows: role's tree", label: "rows of omp_session_files read: role's tree", value: rowsIn("roleTree") },
		{
			short: "rows: id-named",
			label: "rows of omp_session_files read: named by the id table",
			value: rowsIn("idNamed"),
		},
		{
			short: "rows: opened subdirectory",
			label: "rows of omp_session_files read: opened session's subdirectory",
			value: rowsIn("openedSubdir"),
		},
		{ short: "rows: other", label: "rows of omp_session_files read: other", value: rowsIn("other") },
		{
			short: "rows: unattributed",
			label: "rows of omp_session_files read: unattributed",
			value: rowsIn("unattributed"),
		},
		{
			short: "part/slice reads: role's tree",
			label: "part and slice reads: role's tree",
			value: partsIn("roleTree"),
		},
		{
			short: "part/slice reads: id-named",
			label: "part and slice reads: named by the id table",
			value: partsIn("idNamed"),
		},
		{
			short: "part/slice reads: opened subdirectory",
			label: "part and slice reads: opened session's subdirectory",
			value: partsIn("openedSubdir"),
		},
		{ short: "part/slice reads: other", label: "part and slice reads: other", value: partsIn("other") },
		{
			short: "part/slice reads: unattributed",
			label: "part and slice reads: unattributed",
			value: partsIn("unattributed"),
		},
		{
			short: "id-table reads",
			label: "reads of omp_session_files_ids (keyed + other)",
			value: classes("idsKeyed", "idsOtherRead"),
		},
		{
			short: "seq scans of omp_session_files (planned)",
			label: "sequential scans of omp_session_files planned (EXPLAIN of each statement × its runs; only where the server's delta is 0 and both phases add up to it)",
			value: result => plannedScans(result, phase, "omp_session_files"),
		},
		{ short: "whole loads", label: "whole-table loads of omp_session_files", value: classes("sessionWholeLoad") },
		{
			short: "root walks",
			label: "in memory: walks of the sessions root",
			value: result => {
				const memoryCounts = phaseOf(result, phase)?.memory;
				return memoryCounts === undefined || memoryCounts === NOT_MEASURED
					? NOT_MEASURED
					: memoryCounts.listings.rootWalks;
			},
		},
		{
			short: "round trips",
			label: "round trips (ReadyForQuery)",
			value: result => {
				const trips = phaseOf(result, phase)?.roundTrips;
				return trips === undefined || trips === NOT_MEASURED ? NOT_MEASURED : trips.total;
			},
		},
	];
	return metrics.map(metric => ({ ...metric, label: `${PHASE_LABELS[phase]}: ${metric.label}` }));
}

const PHASE_METRICS: Record<PhaseName, PhaseMetric[]> = {
	upToTurn: phaseMetrics("upToTurn"),
	duringTurn: phaseMetrics("duringTurn"),
};

/** Columns of the table by phase that hold whole-start values: the server's scan count and the planned scans' check. */
const PHASE_TABLE_WHOLE_START: PhaseMetric[] = [
	{
		short: "seq scans of omp_session_files (server delta, whole start)",
		label: "omp_session_files seq_scan",
		value: serverScans("omp_session_files"),
	},
	{
		short: "planned seq scans of omp_session_files = server delta",
		label: "omp_session_files: planned seq scans of both phases = server's seq_scan delta",
		value: scanMatch("omp_session_files"),
	},
];

/** Part and slice reads over the whole start by area, or "not measured" on a line written before areas existed. */
const partsByArea = (area: Area) => (result: StartResult) => statements(result).partReadsByArea?.[area] ?? NOT_MEASURED;

const METRICS: Metric[] = [
	{
		label: "opened file",
		value: result => (result.opened.sessionFile ? path.basename(result.opened.sessionFile) : "none"),
	},
	{ label: "right session", value: result => result.rightSession },
	{ label: "answered not found", value: result => result.notFound },
	{ label: "exit code", value: result => result.exitCode ?? "none" },
	{ label: "killed / error", value: result => [result.killed, result.error].filter(Boolean).join("; ") || "no" },
	{ label: "start to exit, ms", value: result => result.timing.totalMs },
	{ label: "spawn to RPC ready, ms", value: result => result.timing.readyMs },
	{ label: "prompt to settled, ms", value: result => result.timing.promptMs },
	{ label: "peak RSS, MB", value: result => result.peakRssMb },
	{ label: "subagent requests to the mock", value: result => result.mock.subagentRequests },
	{ label: "round trips (ReadyForQuery)", value: result => result.roundTrips.total },
	{ label: "client connections", value: result => result.roundTrips.connections },
	{ label: "client protocol messages", value: result => result.roundTrips.clientMessageTotal },
	{ label: "rows returned (all statements)", value: result => result.roundTrips.rows },
	{ label: "statements (proxy: executes + simple queries)", value: result => result.roundTrips.statements },
	{
		label: "statements (server log)",
		value: result => (result.statementLog === NOT_MEASURED ? NOT_MEASURED : result.statementLog.total),
	},
	{
		label: "statements completed (proxy, as pg_stat_statements counts)",
		value: result => result.roundTrips.completedStatements,
	},
	{
		label: "pg_stat_statements calls",
		value: result => (result.pgStatStatements === NOT_MEASURED ? NOT_MEASURED : result.pgStatStatements.calls),
	},
	{ label: "whole-table loads of omp_session_files", value: statementClass("sessionWholeLoad") },
	{ label: "range reads of omp_session_files", value: statementClass("sessionRangeRead") },
	{ label: "list reads of omp_session_files (ANY / IN)", value: statementClass("sessionListRead") },
	{ label: "rows of omp_session_files read: role's directory and below", value: rows("roleTree") },
	{ label: "rows of omp_session_files read: named by the id table", value: rows("idNamed") },
	{ label: "rows of omp_session_files read: other directories", value: rows("other") },
	{
		label: "rows of omp_session_files read: unattributed (no path in result or bound value)",
		value: rows("unattributed"),
	},
	{ label: "keyed reads of omp_session_files_ids", value: statementClass("idsKeyed") },
	{ label: "other reads of omp_session_files_ids", value: statementClass("idsOtherRead") },
	{
		label: "id-table read plan (EXPLAIN, first line)",
		value: result => (typeof result.idsExplain === "string" ? "no id-table read" : result.idsExplain[0]?.plan[0]),
	},
	{ label: "part reads: opened session", value: result => statements(result).partReads.opened },
	{ label: "part reads: role's unnamed files", value: result => statements(result).partReads.roleUnnamed },
	{ label: "part reads: role's other sessions", value: result => statements(result).partReads.roleOther },
	{ label: "part reads: other projects' sessions", value: result => statements(result).partReads.otherProject },
	{ label: "distinct files read: other projects", value: result => statements(result).partReadFiles.otherProject },
	{ label: "slice reads (all owners)", value: statementClass("partsSlice") },
	{
		label: "chunk reads (start + pages)",
		value: result => (statements(result).byClass.partsChunkStart ?? 0) + (statements(result).byClass.partsChunk ?? 0),
	},
	{
		label: "full / from-offset reads",
		value: result => (statements(result).byClass.partsFull ?? 0) + (statements(result).byClass.partsFrom ?? 0),
	},
	{ label: "byte_len IS NULL statements", value: statementClass("byteLenNull") },
	{ label: "lease / fence statements", value: statementClass("leaseOrFence") },
	{ label: "writes", value: statementClass("write") },
	{ label: "omp_session_files seq_scan", value: scan("omp_session_files", "seq_scan") },
	{ label: "omp_session_files seq_tup_read", value: scan("omp_session_files", "seq_tup_read") },
	{ label: "omp_session_files idx_scan", value: scan("omp_session_files", "idx_scan") },
	{ label: "omp_session_files idx_tup_fetch", value: scan("omp_session_files", "idx_tup_fetch") },
	{ label: "omp_session_files_parts seq_scan", value: scan("omp_session_files_parts", "seq_scan") },
	{ label: "omp_session_files_parts idx_scan", value: scan("omp_session_files_parts", "idx_scan") },
	{ label: "omp_session_files_ids seq_scan", value: scan("omp_session_files_ids", "seq_scan") },
	{ label: "omp_session_leases seq_scan", value: scan("omp_session_leases", "seq_scan") },
	{ label: "index scans: omp_session_files_pkey", value: index("omp_session_files_pkey") },
	{ label: "index scans: omp_session_files_cpath", value: index("omp_session_files_cpath") },
	{ label: "index scans: omp_session_files_parts_pkey", value: index("omp_session_files_parts_pkey") },
	{ label: "index scans: omp_session_files_ppath", value: index("omp_session_files_ppath") },
	{ label: "index scans: omp_session_files_ids_pkey", value: index("omp_session_files_ids_pkey") },
	{ label: "index scans: omp_session_files_sid", value: index("omp_session_files_sid") },
	{ label: "in memory: whole-table loads", value: memory(m => m.wholeLoads) },
	{ label: "in memory: rows of whole-table loads", value: memory(m => m.wholeLoadRows) },
	{ label: "in memory: scoped loads", value: memory(m => m.scopedLoads) },
	{ label: "in memory: refresh() without scope", value: memory(m => m.refresh.unscoped) },
	{ label: "in memory: refresh(scope)", value: memory(m => m.refresh.scoped) },
	{ label: "in memory: listings", value: memory(m => m.listings.total) },
	{ label: "in memory: walks of the sessions root", value: memory(m => m.listings.rootWalks) },
	{ label: "in memory: index keys visited (iterators)", value: memory(m => m.listings.keysVisited) },
	{ label: "in memory: index keys visited (per-key helpers)", value: memory(m => m.listings.keysVisitedByHelpers) },
	{ label: "in memory: most keys one listing visited", value: memory(m => m.listings.maxKeysOneListing) },
	{ label: "in memory: listFilesSync calls", value: memory(m => m.listings.byMethod.listFilesSync) },
	{ label: "in memory: listDirsSync calls", value: memory(m => m.listings.byMethod.listDirsSync) },
	{ label: "in memory: listAllSync calls", value: memory(m => m.listings.byMethod.listAllSync) },
	{ label: "in memory: existsSync calls", value: memory(m => m.existsSync.total) },
	{ label: "in memory: statSync calls", value: memory(m => m.statSync.total) },
	{
		label: "in memory: backend readSlices calls",
		value: memory(m =>
			m.hooks?.includes("SqlSessionStorageBackend.readSlices")
				? (m.methodCalls["SqlSessionStorageBackend.readSlices"] ?? 0)
				: NOT_MEASURED,
		),
	},
	{ label: "part and slice reads: role's tree", value: partsByArea("roleTree") },
	{ label: "part and slice reads: named by the id table", value: partsByArea("idNamed") },
	{ label: "part and slice reads: opened session's subdirectory", value: partsByArea("openedSubdir") },
	{ label: "part and slice reads: other", value: partsByArea("other") },
	{
		label: "turn began (first model request), ms after spawn",
		value: result => (result.turn?.started ? result.turn.atMs : NOT_MEASURED),
	},
	{
		label: "planned scans: statements planned / by generic plan / failed / runs not planned",
		value: result => {
			const plans = result.seqScanPlans;
			return plans
				? `${plans.statements} / ${plans.generic ?? NOT_MEASURED} / ${plans.explainFailed} / ${plans.executionsNotExplained}`
				: NOT_MEASURED;
		},
	},
	...SCAN_TABLES.flatMap(table => [
		{
			label: `${table}: planned seq scans up to the turn`,
			value: (result: StartResult) => plannedScans(result, "upToTurn", table),
		},
		{
			label: `${table}: planned seq scans during the turn`,
			value: (result: StartResult) => plannedScans(result, "duringTurn", table),
		},
		{ label: `${table}: planned seq scans of both phases = server's seq_scan delta`, value: scanMatch(table) },
	]),
	...PHASE_METRICS.upToTurn,
	...PHASE_METRICS.duringTurn,
];

/** The metrics of the summary table, by label. */
const SUMMARY_LABELS = [
	"right session",
	"start to exit, ms",
	"round trips (ReadyForQuery)",
	"whole-table loads of omp_session_files",
	"rows of omp_session_files read: other directories",
	"keyed reads of omp_session_files_ids",
	"part reads: other projects' sessions",
	"omp_session_files seq_scan",
	"in memory: listings",
	"in memory: walks of the sessions root",
	"in memory: index keys visited (iterators)",
];
const SUMMARY = METRICS.filter(metric => SUMMARY_LABELS.includes(metric.label));

function show(cell: Cell): string {
	if (cell === undefined) return NOT_MEASURED;
	if (typeof cell === "boolean") return cell ? "yes" : "no";
	return String(cell).replaceAll("|", "\\|");
}

function delta(base: Cell, head: Cell): string {
	if (typeof base !== "number" || typeof head !== "number") return base === head ? "" : "differs";
	const difference = head - base;
	return difference === 0 ? "" : difference > 0 ? `+${difference}` : String(difference);
}

function buildLine(results: Map<string, StartResult>): string {
	const first = results.values().next().value;
	return first ? `\`${first.build.label}\` at \`${first.build.revision}\`` : "none";
}

export function report(baseFile: string, headFile: string): string {
	const base = readResults(baseFile);
	const head = readResults(headFile);
	const cases = [...new Set([...base.keys(), ...head.keys()])];
	const any = base.values().next().value ?? head.values().next().value;
	const out: string[] = [
		"# Session store measurements: base and head",
		"",
		`- Base: ${buildLine(base)}`,
		`- Head: ${buildLine(head)}`,
		any
			? `- Fixture: \`${any.fixture.database}\`, ${any.fixture.files} files in ${any.fixture.directories} directories; schema extras: ${
					Object.entries(any.fixture.schema)
						.filter(([, on]) => on)
						.map(([name]) => name)
						.join(", ") || "none"
				}`
			: "- Fixture: none",
		"- Statement classes come from the server log where a start read it, else from the proxy's classes.",
		"",
		"## Summary",
		"",
		`| Case | ${SUMMARY.map(metric => `${metric.label} (base / head)`).join(" | ")} |`,
		`| --- | ${SUMMARY.map(() => "---").join(" | ")} |`,
	];
	for (const name of cases) {
		const b = base.get(name);
		const h = head.get(name);
		const cells = SUMMARY.map(metric => `${show(b && metric.value(b))} / ${show(h && metric.value(h))}`);
		out.push(`| ${name} | ${cells.join(" | ")} |`);
	}
	const byPhase = [...PHASE_METRICS.upToTurn, ...PHASE_TABLE_WHOLE_START];
	out.push(
		"",
		"## Up to the turn and during it",
		"",
		"The turn begins at the first model request. The opened session's subdirectory is its file's path without `.jsonl`.",
		"A phase's planned sequential scans read \"not measured\" unless the server's `seq_scan` delta over the whole start, shown beside them, is 0 and the planned scans of both phases add up to it: a positive delta is never split between the phases. That delta is the number a check uses.",
		"",
		`| Case | Phase | ${byPhase.map(metric => `${metric.short} (base / head)`).join(" | ")} |`,
		`| --- | --- | ${byPhase.map(() => "---").join(" | ")} |`,
	);
	for (const name of cases) {
		const b = base.get(name);
		const h = head.get(name);
		for (const phase of ["upToTurn", "duringTurn"] as const) {
			const cells = [...PHASE_METRICS[phase], ...PHASE_TABLE_WHOLE_START].map(
				metric => `${show(b && metric.value(b))} / ${show(h && metric.value(h))}`,
			);
			out.push(`| ${name} | ${PHASE_LABELS[phase]} | ${cells.join(" | ")} |`);
		}
	}
	for (const name of cases) {
		const b = base.get(name);
		const h = head.get(name);
		out.push(
			"",
			`## ${name}`,
			"",
			`Flags: \`${(b ?? h)?.flags.join(" ")}\`; environment: \`${JSON.stringify((b ?? h)?.env)}\``,
			"",
		);
		out.push("| Metric | Base | Head | Head − base |", "| --- | --- | --- | --- |");
		for (const metric of METRICS) {
			const baseValue = b && metric.value(b);
			const headValue = h && metric.value(h);
			out.push(`| ${metric.label} | ${show(baseValue)} | ${show(headValue)} | ${delta(baseValue, headValue)} |`);
		}
	}
	return `${out.join("\n")}\n`;
}
