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
		if (/^SELECT byte_len, \S+ AS content_len\b/i.test(text)) return "partsChunkStart";
		if (/^SELECT start_offset, content FROM\b/i.test(text)) return "partsChunk";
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

/** Rows of `omp_session_files` by whose they are, over every read and by class, and the rows id-table reads returned. */
export interface RowOwnerSummary {
	total: Record<RowOwner, number>;
	byClass: Partial<Record<StatementClass, Record<RowOwner, number>>>;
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

	constructor(roleDir: string) {
		this.#rolePrefix = `${path.resolve(roleDir)}/`;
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
	): { column: string; onValue: (value: string | null) => void; onRowWithoutColumn: () => void } | undefined {
		const kind = classifyStatement(sql);
		if (kind === "idsKeyed" || kind === "idsOtherRead") {
			return {
				column: "path",
				onValue: value => {
					this.idRows++;
					if (value !== null) this.#idNamed.add(value);
				},
				onRowWithoutColumn: () => {
					this.idRows++;
				},
			};
		}
		if (!SESSION_ROW_READS.includes(kind)) return undefined;
		const counts = (this.byClass[kind] ??= { roleTree: 0, idNamed: 0, other: 0, unattributed: 0 });
		const bound = BOUND_PATH.exec(sql);
		const boundPath = bound ? params[Number(bound[1]) - 1] : undefined;
		return {
			column: "path",
			onValue: value => {
				counts[this.#owner(value)]++;
			},
			onRowWithoutColumn: () => {
				counts[this.#owner(boundPath?.startsWith("<binary ") ? undefined : boundPath)]++;
			},
		};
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
	/** The text of each distinct whole-table load. */
	wholeLoadStatements: string[];
	/** A few statements no class took, to show what "other" holds. */
	otherSamples: string[];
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
	readonly #rowsByClass: Partial<Record<StatementClass, number>> = {};
	readonly #byClassPath = new Map<string, number>();
	readonly #wholeLoads = new Set<string>();
	readonly #others = new Set<string>();
	#rowsSeen = false;

	constructor(readonly sessionsRoot: string) {}

	add(sql: string, params: readonly (string | null)[], rows?: number): void {
		const kind = classifyStatement(sql);
		this.#total++;
		this.#byClass[kind] = (this.#byClass[kind] ?? 0) + 1;
		if (rows !== undefined) {
			this.#rowsSeen = true;
			this.#rowsByClass[kind] = (this.#rowsByClass[kind] ?? 0) + rows;
		}
		if (kind === "sessionWholeLoad" && this.#wholeLoads.size < 5) this.#wholeLoads.add(sql.trim());
		if (kind === "other" && this.#others.size < 5) this.#others.add(sql.trim().slice(0, 300));
		if (PART_READ_CLASSES.includes(kind) || kind === "sessionKeyedRead") {
			const file = sessionPathParam(params, this.sessionsRoot) ?? "";
			const key = `${kind}\t${file}`;
			this.#byClassPath.set(key, (this.#byClassPath.get(key) ?? 0) + 1);
		}
	}

	summary(context: OwnerContext): StatementSummary {
		const partReads = emptyOwners();
		const partReadFiles = emptyOwners();
		const sessionKeyedReads = emptyOwners();
		const partReadsByClass: StatementSummary["partReadsByClass"] = {};
		const seenFiles = new Set<string>();
		for (const [key, count] of this.#byClassPath) {
			const [kind, file] = key.split("\t") as [StatementClass, string];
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
		}
		return {
			total: this.#total,
			byClass: this.#byClass,
			rowsByClass: this.#rowsSeen ? this.#rowsByClass : undefined,
			partReads,
			partReadsByClass,
			partReadFiles,
			sessionKeyedReads,
			wholeLoadStatements: [...this.#wholeLoads],
			otherSamples: [...this.#others],
		};
	}
}
