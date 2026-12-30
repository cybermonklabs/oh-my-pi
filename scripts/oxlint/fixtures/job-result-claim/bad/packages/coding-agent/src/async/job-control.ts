// `wait` and a kill hand a result to its owner, yet the snapshot inspects it instead of taking its claim.
export function snapshotJobs(manager: Manager, rows: AsyncJob[], viewer: ResultViewer): JobSnapshot[] {
	return rows.map(row => {
		const inspection = manager.inspectResult({ id: row.id, registration: row.registration }, viewer);
		const payload = inspection.visible ? inspection.payload : undefined;
		return { id: row.id, ...(payload?.text ? { resultText: payload.text } : {}) };
	});
}
