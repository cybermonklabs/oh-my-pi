import type { Database, SQLQueryBindings } from "bun:sqlite";

/** Bind parameters per statement; SQLite builds older than 3.32 cap a statement at 999. */
const MAX_BINDS = 999;

export function rowsPerStatement(width: number): number {
	return Math.floor(MAX_BINDS / width);
}

export function valuesList(rows: number, width: number): string {
	const row = `(${Array.from({ length: width }, () => "?").join(", ")})`;
	return Array.from({ length: rows }, () => row).join(", ");
}

/**
 * Write values computed in TypeScript with one `UPDATE … FROM (VALUES …) AS v` per batch of as many
 * rows as one statement can bind, instead of one `UPDATE` per row. `sql` receives the batch's VALUES
 * list; a row's values are `v.column1`, `v.column2`, … in order. Binding (not JSON) stores every
 * value exactly as computed.
 */
export function updateFromValues(
	database: Database,
	rows: readonly (readonly SQLQueryBindings[])[],
	sql: (values: string) => string,
): void {
	if (rows.length === 0) return;
	const width = rows[0].length;
	const batchRows = rowsPerStatement(width);
	for (let start = 0; start < rows.length; start += batchRows) {
		const batch = rows.slice(start, start + batchRows);
		// Batch sizes vary; keep these one-shot statements out of the statement cache.
		using statement = database.prepare(sql(valuesList(batch.length, width)));
		statement.run(...batch.flat());
	}
}

/** Shape of one ingest table write; see {@link ChunkedInsert}. */
export interface ChunkedInsertSpec {
	/** `INSERT` or `INSERT OR IGNORE`. */
	verb: "INSERT" | "INSERT OR IGNORE";
	table: string;
	columns: readonly string[];
	/** SQL expressions naming one logical entry; fork copies repeat them under another `session_file`. */
	identity: readonly string[];
	/**
	 * Physical-row column, besides `session_file`. With it, the first stored row (lowest rowid) of a logical
	 * identity owns it in any transcript, and a writer that learns two physical rows share an identity removes
	 * the later one: an incoming row that loses drops its own stored copy, and an owner drops later duplicates.
	 */
	rowIdentity?: string;
	/** Trailing `ON CONFLICT … DO UPDATE` clause, if any. */
	upsert?: string;
}

/**
 * Multi-row writer for one ingest table: buffers rows and writes them as
 * `INSERT … VALUES (…), (…)` chunks, so the per-statement costs (trigger
 * program setup, statement journal, the temp b-tree SQLite stages trigger
 * inserts through) are paid per chunk instead of per row.
 *
 * Every row passes a first-writer-wins guard: a row whose logical identity
 * another physical row already stored is skipped. By default only another
 * `session_file` claims an entry; `rowIdentity` also distinguishes same-file
 * copies from re-syncs of their own row and reconciles duplicates an older
 * writer stored. A buffered collision flushes first, so the stored outcome
 * equals writing row by row.
 */
export class ChunkedInsert {
	readonly #database: Database;
	readonly #spec: ChunkedInsertSpec;
	readonly #chunkRows: number;
	readonly #chunkSql: string;
	readonly #claimed: string;
	/** Statements of the `rowIdentity` guard; absent when the spec names none. */
	readonly #rowGuard: RowGuard | undefined;
	#params: SQLQueryBindings[] = [];
	#rows = 0;
	/** Logical identity → physical owner of each buffered row. */
	#buffered = new Map<string, string>();
	#changes = 0;

	constructor(database: Database, spec: ChunkedInsertSpec) {
		this.#database = database;
		this.#spec = spec;
		this.#chunkRows = rowsPerStatement(spec.columns.length);
		this.#chunkSql = this.#sql(this.#chunkRows);
		const matches = spec.identity.map(column => `${column} = ?`).join(" AND ");
		this.#claimed = `SELECT 1 FROM ${spec.table} WHERE ${matches} AND session_file <> ? LIMIT 1`;
		const { rowIdentity, table } = spec;
		if (rowIdentity !== undefined) {
			const index = spec.columns.indexOf(rowIdentity);
			if (index < 0) throw new Error(`${table}: rowIdentity ${rowIdentity} is not an inserted column`);
			this.#rowGuard = {
				index,
				owners: `SELECT rowid AS position, session_file, ${rowIdentity} AS row FROM ${table} WHERE ${matches} ORDER BY rowid`,
				findRow: `SELECT rowid AS position FROM ${table} WHERE session_file = ? AND ${rowIdentity} = ?`,
				dropRow: `DELETE FROM ${table} WHERE session_file = ? AND ${rowIdentity} = ?`,
				dropOthers: `DELETE FROM ${table} WHERE ${matches} AND (session_file <> ? OR ${rowIdentity} <> ?)`,
			};
		}
	}

	/** Buffer one row unless another physical row already owns `identity`. */
	add(sessionFile: string, identity: readonly SQLQueryBindings[], values: readonly SQLQueryBindings[]): void {
		const guard = this.#rowGuard;
		const rowId = guard ? (values[guard.index] ?? null) : null;
		const physicalOwner = guard ? `${sessionFile}\0${rowId}` : sessionFile;
		const key = identity.join("\0");
		const owner = this.#buffered.get(key);
		if (owner !== physicalOwner) {
			if (owner !== undefined) this.#flush();
			const owns = guard
				? this.#ownsIdentity(guard, identity, sessionFile, rowId)
				: !this.#database.query(this.#claimed).get(...identity, sessionFile);
			if (!owns) return;
			this.#buffered.set(key, physicalOwner);
		}
		for (const value of values) this.#params.push(value);
		if (++this.#rows === this.#chunkRows) this.#flush();
	}

	/** Write the remaining rows; returns how many stored rows the writer inserted, updated or deleted. */
	finish(): number {
		this.#flush();
		return this.#changes;
	}

	/**
	 * Whether the physical row (`sessionFile`, `rowId`) owns `identity`: no row stores it yet, or this row was
	 * stored first (lowest rowid). This row's stored copy can carry another identity, its own id, when a
	 * writer stored it before it knew the identity. A row that loses drops that stored copy; an owner drops
	 * the later rows that share its identity.
	 */
	#ownsIdentity(
		guard: RowGuard,
		identity: readonly SQLQueryBindings[],
		sessionFile: string,
		rowId: SQLQueryBindings,
	): boolean {
		const stored = this.#database.query<StoredRow, SQLQueryBindings[]>(guard.owners).all(...identity);
		const isThisRow = (row: StoredRow) => row.session_file === sessionFile && row.row === rowId;
		if (stored.length === 0) return true;
		const mine = isThisRow(stored[0])
			? stored[0]
			: this.#database.query<Pick<StoredRow, "position">, SQLQueryBindings[]>(guard.findRow).get(sessionFile, rowId);
		if (mine && mine.position <= stored[0].position) {
			if (stored.some(row => !isThisRow(row))) {
				this.#changes += this.#database.query(guard.dropOthers).run(...identity, sessionFile, rowId).changes;
			}
			return true;
		}
		if (mine) this.#changes += this.#database.query(guard.dropRow).run(sessionFile, rowId).changes;
		return false;
	}

	#flush(): void {
		if (this.#rows === 0) return;
		if (this.#rows === this.#chunkRows) {
			this.#changes += this.#database.query(this.#chunkSql).run(...this.#params).changes;
		} else {
			// Partial chunks vary in size; keep them out of the statement cache.
			using statement = this.#database.prepare(this.#sql(this.#rows));
			this.#changes += statement.run(...this.#params).changes;
		}
		this.#params = [];
		this.#rows = 0;
		this.#buffered.clear();
	}

	#sql(rows: number): string {
		const { verb, table, columns, upsert } = this.#spec;
		const values = valuesList(rows, columns.length);
		return `${verb} INTO ${table} (${columns.join(", ")}) VALUES ${values}${upsert ? ` ${upsert}` : ""}`;
	}
}

/** The statements {@link ChunkedInsertSpec.rowIdentity} adds. */
interface RowGuard {
	/** Index of the row-identity column in the inserted values. */
	index: number;
	/** The stored rows of an identity, the first written first. */
	owners: string;
	/** The stored row of one physical row, whatever identity it carries. */
	findRow: string;
	/** Removes one physical row. */
	dropRow: string;
	/** Removes the rows of an identity other than one physical row. */
	dropOthers: string;
}

/** A stored row of an identity, as {@link RowGuard.owners} reads it. */
interface StoredRow {
	/** Rowid: the order rows were stored in. */
	position: number;
	session_file: string;
	row: SQLQueryBindings;
}
