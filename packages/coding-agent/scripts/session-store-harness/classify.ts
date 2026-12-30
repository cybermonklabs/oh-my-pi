/**
 * Classify the SQL statements the session store sends (as the server log and
 * the counting proxy see them) and the session file a statement's path names.
 * The statement log and the proxy share these classes, so their counts line up.
 */
import * as path from "node:path";

export type StatementClass =
	/** `SELECT … FROM omp_session_files` with no `WHERE`: every row of the table. */
	| "sessionWholeLoad"
	/** A read of `omp_session_files` by a range or prefix of `path`. */
	| "sessionRangeRead"
	/** A read of one `omp_session_files` row by its `path`. */
	| "sessionKeyedRead"
	/** A read of `omp_session_files` rows by a list of paths (`path = ANY(…)`, `path IN (…)`). */
	| "sessionListRead"
	| "sessionOtherRead"
	/** A read of `omp_session_files_ids` by `session_id = …`. */
	| "idsKeyed"
	/** Any other read of `omp_session_files_ids` (a range of ids, say). */
	| "idsOtherRead"
	/** The sliced read of a session's head and tail (`readSlices`). */
	| "partsSlice"
	/** A whole read in one statement (`readFull`). */
	| "partsFull"
	/** A read from an offset (`readFrom`). */
	| "partsFrom"
	/** The first statement of a chunked read (`readChunks`). */
	| "partsChunkStart"
	/** A page of a chunked read. */
	| "partsChunk"
	| "partsOtherRead"
	/** `… WHERE byte_len IS NULL` (the start-up look for unmeasured rows, or its backfill). */
	| "byteLenNull"
	/** Statements on the lease table, the claim and fence advisory locks, and the fence's lock timeout. */
	| "leaseOrFence"
	/** Reads of the blob and reference tables. */
	| "blobRead"
	| "write"
	/** DDL and the start-up advisory lock. */
	| "setup"
	/** The opening of each transaction, `COMMIT` and `ROLLBACK`. */
	| "transaction"
	/** Catalog and settings reads. */
	| "catalog"
	| "other";

/** The classes that read the bytes of one session file by its path. */
export const PART_READ_CLASSES: readonly StatementClass[] = [
	"partsSlice",
	"partsFull",
	"partsFrom",
	"partsChunkStart",
	"partsChunk",
	"partsOtherRead",
];

const TABLE = String.raw`(?:"?public"?\.)?`;
const SESSION_TABLE = new RegExp(String.raw`\b${TABLE}omp_session_files(?![\w])`, "i");
const PARTS_TABLE = new RegExp(String.raw`\b${TABLE}omp_session_files_parts\b`, "i");
const IDS_TABLE = new RegExp(String.raw`\b${TABLE}omp_session_files_ids\b`, "i");
const BLOB_TABLES = new RegExp(String.raw`\b${TABLE}omp_session_files_(?:blobs|refs)\b`, "i");
/** `PG_SESSION_LOCK_CLASS` of the store: the claim and fence advisory locks' first key. */
const SESSION_LOCK_CLASS = 0x6f6d70;

export function classifyStatement(sql: string): StatementClass {
	const text = sql.trim().replace(/\s+/g, " ");
	if (/\bbyte_len IS NULL\b/i.test(text)) return "byteLenNull";
	if (/\block_timeout\b/i.test(text) && !/^BEGIN\b/i.test(text)) return "leaseOrFence";
	if (/\bomp_session_leases\b/i.test(text)) return "leaseOrFence";
	if (new RegExp(String.raw`pg_advisory_xact_lock(?:_shared)?\(\s*${SESSION_LOCK_CLASS}\b`).test(text)) {
		return "leaseOrFence";
	}
	if (/^(BEGIN|START TRANSACTION|COMMIT|ROLLBACK|END)\b/i.test(text)) return "transaction";
	if (/^(CREATE|ALTER|DROP)\b/i.test(text) || /pg_advisory_xact_lock\(/i.test(text)) return "setup";
	const isRead = /^(SELECT|WITH\b(?![\s\S]*\b(INSERT|UPDATE|DELETE)\b))/i.test(text);
	if (!isRead) {
		if (/^(INSERT|UPDATE|DELETE|WITH)\b/i.test(text)) return "write";
		return /pg_catalog|pg_settings|^SHOW\b|^SET\b/i.test(text) ? "catalog" : "other";
	}
	if (IDS_TABLE.test(text)) return /\bsession_id\s*=/i.test(text) ? "idsKeyed" : "idsOtherRead";
	if (PARTS_TABLE.test(text)) {
		if (/^SELECT 0 AS kind, 0 AS start_offset, CASE WHEN/i.test(text)) return "partsSlice";
		if (/^SELECT 0 AS kind, 0 AS start_offset, content\b/i.test(text)) return "partsFull";
		if (/^SELECT 0 AS kind, 0 AS start_offset, byte_len\b/i.test(text)) return "partsFrom";
		if (/^SELECT 0 AS lead_at, byte_len, \S+ AS content_len\b/i.test(text)) return "partsChunkStart";
		if (/^SELECT start_offset, .+? AS len, (?:substr\(|CASE WHEN )/i.test(text)) return "partsChunk";
		return "partsOtherRead";
	}
	if (BLOB_TABLES.test(text)) return "blobRead";
	if (SESSION_TABLE.test(text)) {
		if (!/\bWHERE\b/i.test(text)) return "sessionWholeLoad";
		if (/\bpath\s*(=\s*ANY\s*\(|IN\s*\()/i.test(text)) return "sessionListRead";
		if (/\bpath\s*(>=|>|<=|<|BETWEEN|LIKE)|COLLATE "C"\s*(>=|>|<|<=)|\bsubstr\(path/i.test(text)) {
			return "sessionRangeRead";
		}
		return /\bpath\s*=\s*\$\d+/i.test(text) ? "sessionKeyedRead" : "sessionOtherRead";
	}
	return /pg_catalog|pg_settings|to_regclass|current_setting/i.test(text) ? "catalog" : "other";
}

export interface SessionRange {
	scope: "seededDirectory" | "advisorPrefix" | "otherRange" | "unattributedRange";
	lower?: string;
	upper?: string;
	/** Why an unattributed range's bounds could not be read. */
	reason?: string;
}

const PATH_BOUND = String.raw`\bpath\b\s*(?:COLLATE\s+"C"\s*)?`;
const LOWER_BOUND = new RegExp(String.raw`${PATH_BOUND}>=\s*\$(\d+)`, "gi");
const UPPER_BOUND = new RegExp(String.raw`${PATH_BOUND}<(?![=>])\s*\$(\d+)`, "gi");
const OTHER_BOUND = new RegExp(String.raw`${PATH_BOUND}(?:>(?!=)|<=|<>|!=)|\b(?:BETWEEN|LIKE|ILIKE|SIMILAR|OR)\b`, "i");
/** How the counting proxy marks a bound value it cut. */
const CUT_VALUE = /…\(\d+ chars\)$/;

/**
 * A range read's actual bounds, by the bound values of its one `path >= $n`
 * and one `path < $n`. Any other shape (two ranges, `OR`, `LIKE`, another
 * comparison) or a binary or cut value is unattributed, never the directory.
 */
export function classifySessionRange(
	sql: string,
	params: readonly (string | null)[],
	seededDir: string,
	selectedFile: string,
): SessionRange {
	const lowers = [...sql.matchAll(LOWER_BOUND)];
	const uppers = [...sql.matchAll(UPPER_BOUND)];
	if (lowers.length !== 1 || uppers.length !== 1 || OTHER_BOUND.test(sql)) {
		return { scope: "unattributedRange", reason: "not exactly one `path >= $n` and one `path < $n` bound" };
	}
	const lower = params[Number(lowers[0][1]) - 1];
	const upper = params[Number(uppers[0][1]) - 1];
	if (
		typeof lower !== "string" ||
		typeof upper !== "string" ||
		[lower, upper].some(value => value.startsWith("<binary ") || CUT_VALUE.test(value))
	) {
		return { scope: "unattributedRange", reason: "a bound value is missing, binary or cut" };
	}
	const directory = `${path.resolve(seededDir)}/`;
	const advisor = `${path.resolve(selectedFile).slice(0, -".jsonl".length)}/__advisor`;
	let scope: SessionRange["scope"] = "otherRange";
	if (lower === directory && upper === `${directory.slice(0, -1)}0`) scope = "seededDirectory";
	else if (lower === advisor && upper === `${advisor.slice(0, -1)}s`) scope = "advisorPrefix";
	return { scope, lower, upper };
}

/** Rows of `omp_session_files` by whose they are, over every read and by class, and the rows id-table reads returned. */
export interface RowOwnerSummary {
	total: Record<RowOwner, number>;
	byClass: Partial<Record<StatementClass, Record<RowOwner, number>>>;
	idRows: number;
}

/** The two parts of a start every count is split into: up to the first model request, and the turn from it on. */
export const PHASES = ["upToTurn", "duringTurn"] as const;
export type PhaseName = (typeof PHASES)[number];
/** A statement's phase: 0 up to the turn, 1 during it. */
export type Phase = 0 | 1;

/**
 * Where a row of `omp_session_files`, or a part or slice read, falls, as a
 * check of a store that opens a session by its id reads it. One area each, in
 * this order of precedence:
 *
 * - `roleTree`: in the role's own directory or under it;
 * - `idNamed`: a path a read of `omp_session_files_ids` returned in the start;
 * - `openedSubdir`: under the opened session's subdirectory, its file's path
 *   without `.jsonl` (`<stem>/…`, any depth: its subagents, nested ones and
 *   advisors), which such a check allows during the turn only;
 * - `other`: any other path, which such a check wants at 0;
 * - `unattributed`: a read no path can be read for.
 *
 * A session in the role's directory has its subdirectory in the role's tree,
 * where its reads count.
 */
export type Area = "roleTree" | "idNamed" | "openedSubdir" | "other" | "unattributed";
export const AREAS: readonly Area[] = ["roleTree", "idNamed", "openedSubdir", "other", "unattributed"];

export interface AreaContext {
	roleDir: string;
	/** The session file the start opened; without it no path is in `openedSubdir`. */
	openedFile?: string;
	/** The paths reads of `omp_session_files_ids` returned in the start. */
	idNamed: ReadonlySet<string>;
}

export function emptyAreas(): Record<Area, number> {
	return { roleTree: 0, idNamed: 0, openedSubdir: 0, other: 0, unattributed: 0 };
}

/** The area of `file` (see {@link Area}); null or undefined is unattributed. */
export function classifyArea(file: string | null | undefined, context: AreaContext): Area {
	if (file === null || file === undefined || file === "") return "unattributed";
	const resolved = path.resolve(file);
	if (resolved.startsWith(`${path.resolve(context.roleDir)}/`)) return "roleTree";
	if (context.idNamed.has(file) || context.idNamed.has(resolved)) return "idNamed";
	const opened = context.openedFile;
	if (opened?.endsWith(".jsonl")) {
		const stem = path.resolve(opened).slice(0, -".jsonl".length);
		if (resolved.startsWith(`${stem}/`)) return "openedSubdir";
	}
	return "other";
}

/** Rows of `omp_session_files` in one phase, by area, over every read and by statement class. */
export interface RowAreaPhase {
	total: Record<Area, number>;
	byClass: Partial<Record<StatementClass, Record<Area, number>>>;
	/** Rows reads of `omp_session_files_ids` returned in this phase. */
	idRows: number;
}

/** The classes of every read of `omp_session_files` rows. */
const SESSION_ROW_READS: readonly StatementClass[] = [
	"sessionWholeLoad",
	"sessionRangeRead",
	"sessionKeyedRead",
	"sessionListRead",
	"sessionOtherRead",
];

/** Whose a row of `omp_session_files` is, as a start read it. */
export type RowOwner =
	/** In the role's own directory or under it. */
	| "roleTree"
	/** Elsewhere, at a path a read of the id table returned earlier in the start. */
	| "idNamed"
	| "other"
	/** A row whose path neither its result (no `path` column) nor its statement's bound `path = $n` gives. */
	| "unattributed";

/** `path = $n` in a statement's text: the bound value that names the row it reads. */
const BOUND_PATH = /\bpath\s*=\s*\$(\d+)/i;

/**
 * The rows of `omp_session_files` a start read, by statement class and by
 * whose they are, from the `path` column the counting proxy decodes in each
 * row; a row whose result has no `path` column (`SELECT byte_len … WHERE
 * path = $1`) by its statement's bound `path` value, else as unattributed.
 * Also the paths reads of `omp_session_files_ids` returned.
 */
export class RowOwnerTally {
	readonly #rolePrefix: string;
	readonly #idNamed = new Set<string>();
	readonly byClass: Partial<Record<StatementClass, Record<RowOwner, number>>> = {};
	idRows = 0;
	readonly #roleDir: string;
	/** Per phase: rows in the role's tree and unattributed rows, by class, counted as they arrive. */
	readonly #roleRows: [Partial<Record<StatementClass, number>>, Partial<Record<StatementClass, number>>] = [{}, {}];
	readonly #noPathRows: [Partial<Record<StatementClass, number>>, Partial<Record<StatementClass, number>>] = [{}, {}];
	/** Per phase and class: rows outside the role's tree, by path, whose area is decided once the opened session is known. */
	readonly #outsideRows: [Map<StatementClass, Map<string, number>>, Map<StatementClass, Map<string, number>>] = [
		new Map(),
		new Map(),
	];
	readonly #idRowsByPhase = [0, 0];

	constructor(roleDir: string) {
		this.#roleDir = roleDir;
		this.#rolePrefix = `${path.resolve(roleDir)}/`;
	}

	/** Count one row of class `kind` in `phase` toward its area: `value` its path, or none. */
	#area(kind: StatementClass, phase: Phase, value: string | null | undefined): void {
		if (value === null || value === undefined) {
			this.#noPathRows[phase][kind] = (this.#noPathRows[phase][kind] ?? 0) + 1;
		} else if (value.startsWith(this.#rolePrefix)) {
			this.#roleRows[phase][kind] = (this.#roleRows[phase][kind] ?? 0) + 1;
		} else {
			let paths = this.#outsideRows[phase].get(kind);
			if (!paths) {
				paths = new Map();
				this.#outsideRows[phase].set(kind, paths);
			}
			paths.set(value, (paths.get(value) ?? 0) + 1);
		}
	}

	/** The paths reads of `omp_session_files_ids` returned in the start. */
	get idNamed(): ReadonlySet<string> {
		return this.#idNamed;
	}

	#owner(value: string | null | undefined): RowOwner {
		if (value === null || value === undefined) return "unattributed";
		if (value.startsWith(this.#rolePrefix)) return "roleTree";
		return this.#idNamed.has(value) ? "idNamed" : "other";
	}

	/**
	 * The decoding of `sql`'s rows the proxy should do, run with `params`:
	 * `path` of each read of the session table or the id table.
	 */
	decoder(
		sql: string,
		params: readonly (string | null)[],
		phase: Phase = 0,
	): { column: string; onValue: (value: string | null) => void; onRowWithoutColumn: () => void } | undefined {
		const kind = classifyStatement(sql);
		if (kind === "idsKeyed" || kind === "idsOtherRead") {
			return {
				column: "path",
				onValue: value => {
					this.idRows++;
					this.#idRowsByPhase[phase]++;
					if (value !== null) this.#idNamed.add(value);
				},
				onRowWithoutColumn: () => {
					this.idRows++;
					this.#idRowsByPhase[phase]++;
				},
			};
		}
		if (!SESSION_ROW_READS.includes(kind)) return undefined;
		const counts = (this.byClass[kind] ??= { roleTree: 0, idNamed: 0, other: 0, unattributed: 0 });
		const bound = BOUND_PATH.exec(sql);
		const rawBound = bound ? params[Number(bound[1]) - 1] : undefined;
		const boundPath = rawBound?.startsWith("<binary ") ? undefined : rawBound;
		return {
			column: "path",
			onValue: value => {
				counts[this.#owner(value)]++;
				this.#area(kind, phase, value);
			},
			onRowWithoutColumn: () => {
				counts[this.#owner(boundPath)]++;
				this.#area(kind, phase, boundPath);
			},
		};
	}

	/**
	 * Rows by area (see {@link Area}) in each phase, the opened session being
	 * `openedFile`; a path is id-named when any read of the id table in the
	 * start returned it.
	 */
	areaSummary(openedFile: string | undefined): Record<PhaseName, RowAreaPhase> {
		const context: AreaContext = { roleDir: this.#roleDir, openedFile, idNamed: this.#idNamed };
		const phase = (index: Phase): RowAreaPhase => {
			const total = emptyAreas();
			const byClass: RowAreaPhase["byClass"] = {};
			const bump = (kind: StatementClass, area: Area, by: number) => {
				const counts = (byClass[kind] ??= emptyAreas());
				counts[area] += by;
				total[area] += by;
			};
			for (const [kind, by] of Object.entries(this.#roleRows[index]))
				bump(kind as StatementClass, "roleTree", by ?? 0);
			for (const [kind, by] of Object.entries(this.#noPathRows[index])) {
				bump(kind as StatementClass, "unattributed", by ?? 0);
			}
			for (const [kind, paths] of this.#outsideRows[index]) {
				for (const [file, by] of paths) bump(kind, classifyArea(file, context), by);
			}
			return { total, byClass, idRows: this.#idRowsByPhase[index] };
		};
		return { upToTurn: phase(0), duringTurn: phase(1) };
	}

	/** Rows by owner over every read of the session table, and by class. */
	summary(): RowOwnerSummary {
		const total: Record<RowOwner, number> = { roleTree: 0, idNamed: 0, other: 0, unattributed: 0 };
		for (const counts of Object.values(this.byClass)) {
			total.roleTree += counts.roleTree;
			total.idNamed += counts.idNamed;
			total.other += counts.other;
			total.unattributed += counts.unattributed;
		}
		return { total, byClass: this.byClass, idRows: this.idRows };
	}
}

/** Whose file a statement read, from the session the start opened and the role's own directory. */
export type PathOwner =
	/** The opened session file, or a file under its artifacts directory (its subagents', advisors'). */
	| "opened"
	/** A file directly in the role's directory whose name holds no session id (`current.jsonl`). */
	| "roleUnnamed"
	/** Any other file in or under the role's directory. */
	| "roleOther"
	/** A file of another project directory. */
	| "otherProject"
	| "unknown";

/** `<ISO time with : and . as ->_<id>.jsonl`, the name the session manager gives a session file. */
export const SESSION_FILE_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_.+\.jsonl$/;

export interface OwnerContext {
	sessionsRoot: string;
	roleDir: string;
	openedFile?: string;
	/** The paths reads of `omp_session_files_ids` returned in the start, for the areas of part reads. */
	idNamed?: ReadonlySet<string>;
}

export function classifyPath(file: string, context: OwnerContext): PathOwner {
	const resolved = path.resolve(file);
	if (context.openedFile) {
		const opened = path.resolve(context.openedFile);
		if (resolved === opened || resolved.startsWith(`${opened.slice(0, -".jsonl".length)}/`)) return "opened";
	}
	const roleDir = path.resolve(context.roleDir);
	if (path.dirname(resolved) === roleDir && !SESSION_FILE_NAME.test(path.basename(resolved))) return "roleUnnamed";
	if (resolved.startsWith(`${roleDir}/`)) return "roleOther";
	if (resolved.startsWith(`${path.resolve(context.sessionsRoot)}/`)) return "otherProject";
	return "unknown";
}

/** The first bound value that names a session file under the sessions root, if any. */
export function sessionPathParam(params: readonly (string | null)[], sessionsRoot: string): string | undefined {
	const root = `${path.resolve(sessionsRoot)}/`;
	return params.find((value): value is string => typeof value === "string" && value.startsWith(root));
}

/** Where a directory an in-memory call named sits, from the session the start opened and the role's own directory. */
export type DirOwner = "opened" | "roleDir" | "roleSubdir" | "sessionsRoot" | "otherProject" | "outside";

export function classifyDir(dir: string, context: OwnerContext): DirOwner {
	const resolved = path.resolve(dir);
	if (context.openedFile) {
		const stem = path.resolve(context.openedFile).slice(0, -".jsonl".length);
		if (resolved === stem || resolved.startsWith(`${stem}/`)) return "opened";
	}
	const roleDir = path.resolve(context.roleDir);
	if (resolved === roleDir) return "roleDir";
	if (resolved.startsWith(`${roleDir}/`)) return "roleSubdir";
	const root = path.resolve(context.sessionsRoot);
	if (resolved === root) return "sessionsRoot";
	return resolved.startsWith(`${root}/`) ? "otherProject" : "outside";
}

export interface StatementSummary {
	total: number;
	byClass: Partial<Record<StatementClass, number>>;
	/** Rows the server returned, by class (counted by the proxy only). */
	rowsByClass?: Partial<Record<StatementClass, number>>;
	/** Reads of a session file's bytes by its path (every class of {@link PART_READ_CLASSES}), by whose file. */
	partReads: Record<PathOwner, number>;
	partReadsByClass: Partial<Record<StatementClass, Partial<Record<PathOwner, number>>>>;
	/** Distinct files whose bytes were read, by whose file. */
	partReadFiles: Record<PathOwner, number>;
	/** Keyed reads of `omp_session_files` rows, by whose file. */
	sessionKeyedReads: Record<PathOwner, number>;
	/** Part and slice reads by area (see {@link Area}), over the start. */
	partReadsByArea: Record<Area, number>;
	/** Each count of a phase: up to the first model request, and during the turn. */
	phases: Record<PhaseName, StatementPhase>;
	/** The text of each distinct whole-table load. */
	wholeLoadStatements: string[];
	/** A few statements no class took, to show what "other" holds. */
	otherSamples: string[];
}

/** The statements of one phase. */
export interface StatementPhase {
	total: number;
	byClass: Partial<Record<StatementClass, number>>;
	/** Part and slice reads (every class of {@link PART_READ_CLASSES}) by area. */
	partReadsByArea: Record<Area, number>;
	partReadsByClassAndArea: Partial<Record<StatementClass, Partial<Record<Area, number>>>>;
	/** Distinct files whose bytes were read in this phase, by area. */
	partReadFilesByArea: Record<Area, number>;
}

function emptyOwners(): Record<PathOwner, number> {
	return { opened: 0, roleUnnamed: 0, roleOther: 0, otherProject: 0, unknown: 0 };
}

/**
 * Counts of statements by class, and of the session files they read by path,
 * kept by (class, path) so that whose file a read was can be decided once the
 * opened session is known, after the start.
 */
export class StatementTally {
	#total = 0;
	readonly #byClass: Partial<Record<StatementClass, number>> = {};
	readonly #phaseTotals = [0, 0];
	readonly #phaseByClass: [Partial<Record<StatementClass, number>>, Partial<Record<StatementClass, number>>] = [
		{},
		{},
	];
	readonly #rowsByClass: Partial<Record<StatementClass, number>> = {};
	readonly #byClassPath = new Map<string, number>();
	readonly #wholeLoads = new Set<string>();
	readonly #others = new Set<string>();
	#rowsSeen = false;

	constructor(readonly sessionsRoot: string) {}

	add(sql: string, params: readonly (string | null)[], rows?: number, phase: Phase = 0): void {
		const kind = classifyStatement(sql);
		this.#total++;
		this.#byClass[kind] = (this.#byClass[kind] ?? 0) + 1;
		this.#phaseTotals[phase]++;
		this.#phaseByClass[phase][kind] = (this.#phaseByClass[phase][kind] ?? 0) + 1;
		if (rows !== undefined) {
			this.#rowsSeen = true;
			this.#rowsByClass[kind] = (this.#rowsByClass[kind] ?? 0) + rows;
		}
		if (kind === "sessionWholeLoad" && this.#wholeLoads.size < 5) this.#wholeLoads.add(sql.trim());
		if (kind === "other" && this.#others.size < 5) this.#others.add(sql.trim().slice(0, 300));
		if (PART_READ_CLASSES.includes(kind) || kind === "sessionKeyedRead") {
			const file = sessionPathParam(params, this.sessionsRoot) ?? "";
			const key = `${phase}\t${kind}\t${file}`;
			this.#byClassPath.set(key, (this.#byClassPath.get(key) ?? 0) + 1);
		}
	}

	summary(context: OwnerContext): StatementSummary {
		const partReads = emptyOwners();
		const partReadFiles = emptyOwners();
		const sessionKeyedReads = emptyOwners();
		const partReadsByClass: StatementSummary["partReadsByClass"] = {};
		const seenFiles = new Set<string>();
		const areaContext: AreaContext = {
			roleDir: context.roleDir,
			openedFile: context.openedFile,
			idNamed: context.idNamed ?? new Set(),
		};
		const partReadsByArea = emptyAreas();
		const phases = PHASES.map((_name, index): StatementPhase => ({
			total: this.#phaseTotals[index],
			byClass: this.#phaseByClass[index],
			partReadsByArea: emptyAreas(),
			partReadsByClassAndArea: {},
			partReadFilesByArea: emptyAreas(),
		}));
		const seenInPhase = [new Set<string>(), new Set<string>()];
		for (const [key, count] of this.#byClassPath) {
			const [phaseText, kind, file] = key.split("\t") as [string, StatementClass, string];
			const owner = file ? classifyPath(file, context) : "unknown";
			if (kind === "sessionKeyedRead") {
				sessionKeyedReads[owner] += count;
				continue;
			}
			partReads[owner] += count;
			const byOwner = (partReadsByClass[kind] ??= {});
			byOwner[owner] = (byOwner[owner] ?? 0) + count;
			if (!seenFiles.has(file)) {
				seenFiles.add(file);
				partReadFiles[owner]++;
			}
			const index = Number(phaseText) as Phase;
			const area = classifyArea(file, areaContext);
			const inPhase = phases[index];
			partReadsByArea[area] += count;
			inPhase.partReadsByArea[area] += count;
			const byArea = (inPhase.partReadsByClassAndArea[kind] ??= {});
			byArea[area] = (byArea[area] ?? 0) + count;
			if (!seenInPhase[index].has(file)) {
				seenInPhase[index].add(file);
				inPhase.partReadFilesByArea[area]++;
			}
		}
		return {
			total: this.#total,
			byClass: this.#byClass,
			rowsByClass: this.#rowsSeen ? this.#rowsByClass : undefined,
			partReads,
			partReadsByClass,
			partReadFiles,
			sessionKeyedReads,
			partReadsByArea,
			phases: { upToTurn: phases[0], duringTurn: phases[1] },
			wholeLoadStatements: [...this.#wholeLoads],
			otherSamples: [...this.#others],
		};
	}
}
