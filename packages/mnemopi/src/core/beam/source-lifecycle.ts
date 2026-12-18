/**
 * The source-lifecycle rule for derived rows. A fact, or a memoria projection, is retired
 * with the working or episodic memory it came from once that row is superseded
 * (`memory_edit invalidate`) or past its `valid_until`. A derived row whose source no
 * longer exists stays: nothing contradicts it.
 *
 * Returns SQL, for a WHERE clause, that is true while the row that `sourceColumn` names is
 * live. Each correlated probe is a lookup by the source table's id. It binds the current
 * time once per tier: pass {@link sourceLiveParams} where it appears.
 */
export function sourceLiveSql(sourceColumn: string): string {
	return ["working_memory", "episodic_memory"]
		.map(
			table =>
				`NOT EXISTS (SELECT 1 FROM ${table} src WHERE src.id = ${sourceColumn} AND (src.superseded_by IS NOT NULL OR (src.valid_until IS NOT NULL AND src.valid_until <= ?)))`,
		)
		.join(" AND ");
}

/** The parameters {@link sourceLiveSql} binds, in order. */
export function sourceLiveParams(nowIso: string): [string, string] {
	return [nowIso, nowIso];
}
