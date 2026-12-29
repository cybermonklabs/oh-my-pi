import * as path from "node:path";
import {
	classifySessionRange,
	classifyStatement,
	PART_READ_CLASSES,
	type SessionRange,
	sessionPathParam,
	type StatementSummary,
	StatementTally,
} from "./classify";
import { type FixtureMeta, type FixtureSession, HarnessError } from "./common";

export type RecentSurface = "continue" | "open-session";
export type RecentExpectation = "optimized" | "negative";

export interface RecentFixture {
	sessionsRoot: string;
	dir: string;
	files: string[];
	ids: string[];
	selected: FixtureSession;
}

/** The names the consumer fixture gives its recent-selection sessions; {@link assessRecentFixture} checks what is stored. */
export function recentFixture(sessionsRoot: string): RecentFixture {
	const dir = path.join(sessionsRoot, "--bl-k3--");
	const ids = Array.from({ length: 30 }, (_, n) => `fb4a0000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`);
	const files = ids.map((id, n) => {
		const time = new Date(Date.parse("2026-12-05T00:00:00.000Z") + n * 1000).toISOString().replace(/[:.]/g, "-");
		return path.join(dir, `${time}_${id}.jsonl`);
	});
	return { sessionsRoot, dir, files, ids, selected: { id: ids[27], path: files[27] } };
}

/** The consumer fixture receipt the probe and the saved replay read. */
export interface RecentFixtureState {
	sessionsRoot: string;
	agentDir: string;
	meta: FixtureMeta;
	seededTemplate: string;
	headRevision: string;
	steps: Array<{ step: string; ok: boolean }>;
}

export interface FixtureReceipt {
	file: string;
	sha256: string;
	seededTemplate: string;
	headRevision: string;
	stepsOk: boolean;
}

export async function readFixtureReceipt(
	file: string,
): Promise<{ state: RecentFixtureState; receipt: FixtureReceipt }> {
	const bytes = await Bun.file(file).bytes();
	const state = JSON.parse(new TextDecoder().decode(bytes)) as RecentFixtureState;
	return {
		state,
		receipt: {
			file: path.resolve(file),
			sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
			seededTemplate: state.seededTemplate,
			headRevision: state.headRevision,
			stepsOk: state.steps.length > 0 && state.steps.every(step => step.ok === true),
		},
	};
}

/** A row of the session table as the precondition reads it. */
export interface StoredFileRow {
	path: string;
	mtime_ms: number | bigint | string;
	byte_len: number | bigint | string | null;
}

/** Kind 0 is the session row's own content, from byte 0; kind 1 a part at its `start_offset`, as `readFull` reads them. */
export interface StoredContentRow {
	path: string;
	kind: number | string;
	start_offset: number | bigint | string;
	content: string;
}

export interface RecentFixtureFile {
	path: string;
	mtimeMs: number;
	byteLen: number | null;
	storedBytes: number;
	contiguous: boolean;
	headerId: string | null;
	headerCwd: string | null;
	messages: number;
	malformedLines: number;
}

export interface RecentFixturePrecondition {
	observed: "the copied run database, before the measured child starts";
	/** Every file the seeded directory's range holds, newest first by `mtime_ms`. */
	files: RecentFixtureFile[];
	/** The cwd session 27's header records, where the measured children start unless `--cwd` names another. */
	selectedCwd: string | null;
	missing: string[];
	unexpected: string[];
	violations: string[];
	ok: boolean;
}

function jsonObject(line: string | undefined): Record<string, unknown> | undefined {
	if (!line) return undefined;
	try {
		const value: unknown = JSON.parse(line);
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function storedFile(row: StoredFileRow, pieces: readonly StoredContentRow[]): RecentFixtureFile {
	const ordered = pieces
		.map(piece => ({ kind: Number(piece.kind), offset: Number(piece.start_offset), content: piece.content }))
		.sort((a, b) => a.kind - b.kind || a.offset - b.offset);
	let storedBytes = 0;
	let contiguous = ordered[0]?.kind === 0;
	for (const piece of ordered) {
		if (piece.kind !== 0 && piece.offset !== storedBytes) contiguous = false;
		storedBytes += Buffer.byteLength(piece.content);
	}
	const lines = ordered
		.map(piece => piece.content)
		.join("")
		.split("\n");
	const headerAt = jsonObject(lines[0])?.type === "title" ? 1 : 0;
	const header = jsonObject(lines[headerAt]);
	let messages = 0;
	let malformedLines = 0;
	for (const line of lines.slice(headerAt + 1)) {
		if (line === "") continue;
		const entry = jsonObject(line);
		if (!entry) malformedLines++;
		else if (entry.type === "message") messages++;
	}
	return {
		path: row.path,
		mtimeMs: Number(row.mtime_ms),
		byteLen: row.byte_len === null ? null : Number(row.byte_len),
		storedBytes,
		contiguous,
		headerId: header?.type === "session" && typeof header.id === "string" ? header.id : null,
		headerCwd: header?.type === "session" && typeof header.cwd === "string" ? header.cwd : null,
		messages,
		malformedLines,
	};
}

/**
 * The stored fixture the measurement depends on: exactly its 30 files in the
 * seeded directory's range, newest first by strictly decreasing `mtime_ms`,
 * each with contiguous bytes of its `byte_len` and a valid header naming its
 * id; the newest two without a message, and session 27 with one and a recorded cwd.
 */
export function assessRecentFixture(
	fixture: RecentFixture,
	listing: readonly StoredFileRow[],
	content: readonly StoredContentRow[],
): RecentFixturePrecondition {
	const pieces = Map.groupBy(content, row => row.path);
	const files = listing.map(row => storedFile(row, pieces.get(row.path) ?? []));
	const listed = files.map(file => file.path);
	const missing = fixture.files.filter(file => !listed.includes(file));
	const unexpected = listed.filter(file => !fixture.files.includes(file));
	const violations: string[] = [];
	if (missing.length > 0 || unexpected.length > 0) {
		violations.push(`The seeded directory holds ${listed.length} files, not the fixture's ${fixture.files.length}`);
	} else {
		const newestFirst = [...fixture.files].reverse();
		if (
			listed.some((file, index) => file !== newestFirst[index]) ||
			files.some((file, index) => index > 0 && file.mtimeMs >= files[index - 1].mtimeMs)
		) {
			violations.push("The seeded sessions are not ordered 29 to 0 by strictly decreasing modification time");
		}
	}
	const byPath = new Map(files.map(file => [file.path, file]));
	fixture.files.forEach((file, n) => {
		const stored = byPath.get(file);
		if (!stored) return;
		const name = path.basename(file);
		if (stored.headerId !== fixture.ids[n])
			violations.push(`${name} has no valid session header naming ${fixture.ids[n]}`);
		if (!stored.contiguous || stored.byteLen !== stored.storedBytes) {
			violations.push(`${name}'s stored parts are not contiguous or differ from its byte_len`);
		}
		if (stored.malformedLines > 0) violations.push(`${name} holds ${stored.malformedLines} malformed lines`);
		if (n >= 28 && stored.messages !== 0) violations.push(`${name} is not an empty session`);
		if (n === 27 && stored.messages === 0) violations.push(`${name}, the session to select, holds no message`);
		if (n === 27 && stored.headerCwd === null) violations.push(`${name}, the session to select, records no cwd`);
	});
	return {
		observed: "the copied run database, before the measured child starts",
		files,
		selectedCwd: byPath.get(fixture.selected.path)?.headerCwd ?? null,
		missing,
		unexpected,
		violations,
		ok: violations.length === 0,
	};
}

export interface RecentStatement {
	sql: string;
	params: (string | null)[];
	rows: number;
	completed: number;
	surfaceWindow: boolean;
	scope: "operation" | "outside";
	class?: string;
	phase?: 0 | 1;
	paramTypes?: number[];
	tag?: string;
	error?: string;
}

export type RecentRangeRead = SessionRange &
	Omit<RecentStatement, "scope"> & {
		innerScope: RecentStatement["scope"];
		/** Seeded session files inside the range's bounds; 0 for an unattributed range. */
		seededFiles: number;
	};

export interface RecentCounts {
	statements: number;
	completedStatements: number;
	summary: StatementSummary;
	partReadStatements: number;
	partReadFiles: number;
	partPaths: string[];
	partReadsByPath: Record<string, number>;
	partReadsByDir: Record<string, number>;
	unattributedPartReads: number;
	seededDirectoryReads: number;
	advisorPrefixReads: number;
	rangeReads: RecentRangeRead[];
	otherMetadata: RecentStatement[];
}

// PostgreSQL's C collation orders the bounds by their UTF-8 bytes.
function inRange(file: string, lower: string, upper: string): boolean {
	const bytes = Buffer.from(file);
	return Buffer.compare(bytes, Buffer.from(lower)) >= 0 && Buffer.compare(bytes, Buffer.from(upper)) < 0;
}

function countRecent(fixture: RecentFixture, statements: readonly RecentStatement[]): RecentCounts {
	const tally = new StatementTally(fixture.sessionsRoot);
	const partReadsByPath: Record<string, number> = {};
	const partReadsByDir: Record<string, number> = {};
	const rangeReads: RecentRangeRead[] = [];
	const otherMetadata: RecentStatement[] = [];
	let partReadStatements = 0;
	let unattributedPartReads = 0;
	let completedStatements = 0;
	for (const statement of statements) {
		const kind = classifyStatement(statement.sql);
		tally.add(statement.sql, statement.params, statement.rows);
		completedStatements += statement.completed;
		if (kind === "sessionRangeRead") {
			const range = classifySessionRange(statement.sql, statement.params, fixture.dir, fixture.selected.path);
			const { lower, upper } = range;
			const seededFiles =
				lower === undefined || upper === undefined
					? 0
					: fixture.files.filter(file => inRange(file, lower, upper)).length;
			rangeReads.push({ ...statement, ...range, innerScope: statement.scope, seededFiles });
		} else if (["sessionWholeLoad", "sessionKeyedRead", "sessionListRead", "sessionOtherRead"].includes(kind)) {
			otherMetadata.push(statement);
		}
		if (!PART_READ_CLASSES.includes(kind)) continue;
		partReadStatements++;
		const file = sessionPathParam(statement.params, fixture.sessionsRoot);
		if (!file) {
			unattributedPartReads++;
			continue;
		}
		partReadsByPath[file] = (partReadsByPath[file] ?? 0) + 1;
		const dir = path.dirname(file);
		partReadsByDir[dir] = (partReadsByDir[dir] ?? 0) + 1;
	}
	const partPaths = Object.keys(partReadsByPath);
	return {
		statements: statements.length,
		completedStatements,
		summary: tally.summary({
			sessionsRoot: fixture.sessionsRoot,
			roleDir: fixture.dir,
			openedFile: fixture.selected.path,
		}),
		partReadStatements,
		partReadFiles: partPaths.length,
		partPaths,
		partReadsByPath,
		partReadsByDir,
		unattributedPartReads,
		seededDirectoryReads: rangeReads.filter(read => read.scope === "seededDirectory").length,
		advisorPrefixReads: rangeReads.filter(read => read.scope === "advisorPrefix").length,
		rangeReads,
		otherMetadata,
	};
}

export interface RecentAssessment {
	operation: RecentSurface;
	window: "before-launch-through-get_state" | "open_session-request-through-response";
	expectation: RecentExpectation;
	required:
		| {
				seededDirectoryReads: number;
				seededDirectoryRows: number;
				distinctCandidateFiles: string[];
				sessionWholeLoads: number;
		  }
		| { moreThanCandidateFiles: number };
	answer: Record<string, unknown>;
	wholeChild: RecentCounts;
	surfaceWindow: RecentCounts;
	innerSelection: RecentCounts;
	outsideInnerSelection: RecentCounts;
	outsideSurfaceWindow: RecentCounts;
	violations: string[];
	ok: boolean;
}

export function assessRecentSurface(
	operation: RecentSurface,
	fixture: RecentFixture,
	answer: Record<string, unknown>,
	statements: readonly RecentStatement[],
	expectation: RecentExpectation,
): RecentAssessment {
	const window = statements.filter(statement => statement.surfaceWindow);
	const surfaceWindow = countRecent(fixture, window);
	const candidates = fixture.files.slice(27).reverse();
	const violations: string[] = [];
	if (answer.sessionId !== fixture.selected.id || answer.sessionFile !== fixture.selected.path)
		violations.push("The public response did not select session 27 of the seeded fixture");
	if (operation === "open-session" && (answer.cancelled !== false || answer.resumed !== true))
		violations.push("open_session did not report a completed resume");
	if (expectation === "optimized") {
		if (surfaceWindow.seededDirectoryReads !== 1) violations.push("The seeded directory must be loaded exactly once");
		for (const read of surfaceWindow.rangeReads) {
			if (
				read.scope === "seededDirectory" &&
				(read.rows !== fixture.files.length || read.completed !== 1 || read.error)
			) {
				violations.push(
					`The seeded-directory read returned ${read.rows} rows in ${read.completed} completions${read.error ? ` (${read.error})` : ""}, not ${fixture.files.length} rows`,
				);
			}
			if (read.scope === "unattributedRange")
				violations.push(`A metadata range read is unattributed: ${read.reason}`);
			if (read.scope !== "seededDirectory" && read.seededFiles > 0)
				violations.push(`A ${read.scope} read also covers ${read.seededFiles} seeded session files`);
		}
		if ((surfaceWindow.summary.byClass.sessionWholeLoad ?? 0) !== 0)
			violations.push("The surface made a whole metadata load");
		if (surfaceWindow.unattributedPartReads !== 0)
			violations.push("Some session-content statements have no attributable file");
		if (
			surfaceWindow.partPaths.length !== candidates.length ||
			candidates.some(file => !surfaceWindow.partPaths.includes(file))
		)
			violations.push("The surface did not read exactly the three candidate files (29, 28, 27)");
		const firstReads = surfaceWindow.partPaths;
		if (candidates.some((file, index) => firstReads[index] !== file))
			violations.push("The candidate files were not read newest first");
	} else if (surfaceWindow.partReadFiles <= candidates.length) {
		violations.push("The negative control did not read more than three distinct session files");
	}
	return {
		operation,
		window: operation === "continue" ? "before-launch-through-get_state" : "open_session-request-through-response",
		expectation,
		required:
			expectation === "optimized"
				? {
						seededDirectoryReads: 1,
						seededDirectoryRows: fixture.files.length,
						distinctCandidateFiles: candidates,
						sessionWholeLoads: 0,
					}
				: { moreThanCandidateFiles: 3 },
		answer,
		wholeChild: countRecent(fixture, statements),
		surfaceWindow,
		innerSelection: countRecent(
			fixture,
			window.filter(statement => statement.scope === "operation"),
		),
		outsideInnerSelection: countRecent(
			fixture,
			window.filter(statement => statement.scope === "outside"),
		),
		outsideSurfaceWindow: countRecent(
			fixture,
			statements.filter(statement => !statement.surfaceWindow),
		),
		violations,
		ok: violations.length === 0,
	};
}

interface SavedRecentRecord {
	clause: RecentSurface;
	response: Record<string, unknown>;
	rawProxyStatements: string;
	ops?: Array<{ wire: { statements: number; completedStatements: number } }>;
	surfaceProxyCounts?: { total: { statements: number; completedStatements: number } };
}

/** What a saved replay observes again, and what only the bound receipt stands for. */
export interface SavedFixtureEvidence {
	receipt: FixtureReceipt;
	reobserved: string;
	notReobserved: string;
}

export async function reclassifyRecentSurfaces(options: {
	input: string;
	stateFile: string;
	rawDir?: string;
	expectation: RecentExpectation;
}): Promise<
	Array<{
		sourceInput: string;
		fixture: SavedFixtureEvidence;
		originalRecord: SavedRecentRecord;
		rawInput: string;
		assessment: RecentAssessment;
	}>
> {
	const { state, receipt } = await readFixtureReceipt(options.stateFile);
	// The receipt is a replay's only binding to the stored fixture, so it must record completed seed steps.
	if (!receipt.stepsOk) throw new HarnessError("The fixture state does not record completed seed steps");
	const fixture = recentFixture(state.sessionsRoot);
	const evidence: SavedFixtureEvidence = {
		receipt,
		reobserved:
			"statement windows and classes, range bounds with their returned rows and completions, and content-read paths, from the saved raw proxy statements",
		notReobserved:
			"the stored session paths, modification times, headers and message counts: saved evidence holds no session bytes, so the receipt is the fixture's only binding",
	};
	const records = Bun.JSONL.parse(await Bun.file(options.input).text()) as SavedRecentRecord[];
	const results = [];
	for (const operation of ["continue", "open-session"] as const) {
		const selected = records.filter(record => record.clause === operation);
		if (selected.length !== 1) throw new HarnessError(`Expected one saved ${operation} operation record`);
		const originalRecord = selected[0];
		const rawInput = options.rawDir
			? path.join(options.rawDir, path.basename(originalRecord.rawProxyStatements))
			: originalRecord.rawProxyStatements;
		const statements = Bun.JSONL.parse(await Bun.file(rawInput).text()) as RecentStatement[];
		const assessment = assessRecentSurface(
			operation,
			fixture,
			originalRecord.response,
			statements,
			options.expectation,
		);
		const totals = originalRecord.surfaceProxyCounts?.total ?? originalRecord.ops?.[0]?.wire;
		if (
			!totals ||
			assessment.surfaceWindow.statements !== totals.statements ||
			assessment.surfaceWindow.completedStatements !== totals.completedStatements
		) {
			assessment.violations.push("The saved raw surface statements do not match the original proxy totals");
			assessment.ok = false;
		}
		results.push({ sourceInput: options.input, fixture: evidence, originalRecord, rawInput, assessment });
	}
	return results;
}
