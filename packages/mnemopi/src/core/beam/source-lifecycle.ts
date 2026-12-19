/**
 * The lifecycle rule for memory rows and the rows derived from them.
 *
 * A working or episodic memory is retired once it is superseded (`memory_edit invalidate`)
 * or expired. The expiry policy is `normalizeExpiry`'s (util/datetime.ts): a null
 * `valid_until` never expires; one that parses expires at its instant; a non-null one that
 * does not parse counts as expired. Writers and the migration at open store every expiry as
 * a UTC `toISOString` instant; the SQL here reads an expiry with the same parser
 * (`mnemopi_expiry_ms`, db.ts), so a value an older client writes after the bank opened, in
 * any spelling the writers accept, expires at its instant before any rewrite.
 *
 * A fact, or a memoria projection, is retired with its source: the row with its source id
 * in either tier, so a retired row in either tier hides it. `importFromDict` refuses an
 * import that would give the two tiers one id; `remember` and sleep consolidation mint fresh
 * ids (a caller-given `remember` id is not checked against the episodic tier). A derived row
 * whose source no longer exists stays: nothing contradicts it.
 */

import { expiryRetiresAt } from "../../util/datetime";
import type { BeamMemoryState } from "./types";

/**
 * SQL true while the expiry in `column` has not passed (null: never). The one expiry predicate
 * for every reader: linear recall and its cache check, polyphonic recall, context, graph
 * linking and fact visibility. Binds the current time (an ISO string) once.
 */
export function unexpiredSql(column: string): string {
	return `(${column} IS NULL OR mnemopi_expiry_ms(${column}) > mnemopi_expiry_ms(?))`;
}

/** SQL true when the memory row at `alias` is retired. Binds the current time (an ISO string) once. */
export function retiredRowSql(alias: string): string {
	return `(${alias}.superseded_by IS NOT NULL OR NOT ${unexpiredSql(`${alias}.valid_until`)})`;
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

/**
 * Whether recall hides a working or episodic memory row already read into JavaScript:
 * superseded, or expired by `normalizeExpiry`'s policy (an unparseable expiry included). The
 * same rule as {@link retiredRowSql}, through the same parser, with no query.
 */
export function memoryRowRetired(
	row: { readonly superseded_by?: unknown; readonly valid_until?: unknown },
	now: number = Date.now(),
): boolean {
	if (row.superseded_by !== null && row.superseded_by !== undefined) return true;
	const retiresAt = expiryRetiresAt(row.valid_until);
	return retiresAt !== null && retiresAt <= now;
}
