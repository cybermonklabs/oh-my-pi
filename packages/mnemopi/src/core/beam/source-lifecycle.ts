/**
 * The lifecycle rule for memory rows and the rows derived from them.
 *
 * A working or episodic memory is retired once it is superseded (`memory_edit invalidate`)
 * or expired. The expiry policy is `normalizeExpiry`'s (util/datetime.ts): a null
 * `valid_until` never expires; one that parses expires at its instant; a non-null one that
 * does not parse counts as expired. Writers and the migration at open store every expiry as
 * a UTC `toISOString` instant; the SQL here still compares instants with `julianday()`, and
 * counts a value `julianday()` cannot read as expired, so a row an older client wrote after
 * the bank opened follows the same policy, failing closed.
 *
 * A fact, or a memoria projection, is retired with its source: the row with its source id
 * in either tier, so a retired row in either tier hides it. `importFromDict` refuses an
 * import that would give the two tiers one id; `remember` and sleep consolidation mint fresh
 * ids (a caller-given `remember` id is not checked against the episodic tier). A derived row
 * whose source no longer exists stays: nothing contradicts it.
 */

import type { BeamMemoryState } from "./types";

/** SQL true while the expiry in `column` has not passed (null: never). Binds the current time once. */
export function unexpiredSql(column: string): string {
	return `(${column} IS NULL OR COALESCE(julianday(${column}) > julianday(?), 0))`;
}

/** SQL true when the memory row at `alias` is retired. Binds the current time once. */
export function retiredRowSql(alias: string): string {
	return `(${alias}.superseded_by IS NOT NULL OR (${alias}.valid_until IS NOT NULL AND COALESCE(julianday(${alias}.valid_until) <= julianday(?), 1)))`;
}

/**
 * SQL, for a WHERE clause, true while the derived row whose source id is `sourceColumn`
 * stays visible. Parenthesized, so `NOT` and `AND` apply to the whole rule. Each correlated
 * probe is a lookup by the tier's id. Pass {@link sourceLiveParams} where it appears.
 */
export function sourceLiveSql(sourceColumn: string): string {
	const probes = ["working_memory", "episodic_memory"].map(
		table => `NOT EXISTS (SELECT 1 FROM ${table} src WHERE src.id = ${sourceColumn} AND ${retiredRowSql("src")})`,
	);
	return `(${probes.join(" AND ")})`;
}

/** The parameters {@link sourceLiveSql} binds, in order. */
export function sourceLiveParams(nowIso: string): [string, string] {
	return [nowIso, nowIso];
}

/**
 * Whether recall hides the fact `factId` because its source is retired, by {@link sourceLiveSql}.
 * False for an unknown fact and for a fact whose source no longer exists.
 */
export function factSourceRetired(beam: BeamMemoryState, factId: string): boolean {
	const row = beam.db
		.query(`SELECT 1 FROM facts f WHERE f.fact_id = ? AND NOT ${sourceLiveSql("f.source_msg_id")} LIMIT 1`)
		.get(factId, ...sourceLiveParams(new Date().toISOString()));
	return row !== null;
}
