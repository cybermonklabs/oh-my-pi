/**
 * The lifecycle rule for memory rows and the rows derived from them.
 *
 * A working or episodic memory is retired once it is superseded (`memory_edit invalidate`)
 * or its `valid_until` instant has passed. Instants are compared, not strings: a stored
 * `valid_until` keeps whatever spelling it was written with (`Z`, `-02:00`, …), and
 * `julianday()` reads every ISO-8601 offset form. A `valid_until` that does not parse
 * does not retire its row.
 *
 * A fact, or a memoria projection, is retired with its source: the row with its source id
 * in either tier, so a retired row in either tier hides it. `importFromDict` skips a row
 * whose id the other tier already holds; `remember` and sleep consolidation mint fresh ids
 * (a caller-given `remember` id is not checked against the episodic tier). A derived row
 * whose source no longer exists stays: nothing contradicts it.
 */

import type { BeamMemoryState } from "./types";

/** SQL true when the memory row at `alias` is retired. Binds the current time once. */
export function retiredRowSql(alias: string): string {
	return `(${alias}.superseded_by IS NOT NULL OR (${alias}.valid_until IS NOT NULL AND julianday(${alias}.valid_until) <= julianday(?)))`;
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
