// The snapshot inspects a result it would hand over, then reads the row past its listed reads; its lines are gone.
export function snapshotJobs(manager: Manager, rows: AsyncJob[], viewer: ResultViewer): JobSnapshot[] {
	return rows.map(row => {
		const inspection = manager.inspectResult({ id: row.id, registration: row.registration }, viewer);
		const payload = inspection.visible ? inspection.payload : undefined;
		return {
			id: row.id,
			...(payload?.structured ? { structured: payload.structured } : {}),
			resultText: row.resultText,
		};
	});
}
