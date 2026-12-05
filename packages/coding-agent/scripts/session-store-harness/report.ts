/**
 * Turn the JSON lines of a base run and a head run (one line per start, as
 * `start` and `run` print them) into Markdown: a summary table of every case,
 * then one table per case with base and head side by side.
 *
 * A count with no source reads "not measured", never 0. Statement classes
 * come from the server log when the start read it, else from the proxy's
 * classes, which count the same statements (the statement count of each says
 * which source a start had).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { RowOwner, StatementClass, StatementSummary } from "./classify";
import { type MemorySummary, NOT_MEASURED, type StartResult } from "./start";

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
