export function procView(manager: Manager, job: AsyncJob, viewer: ResultViewer): string {
	const inspection = manager.inspectResult({ id: job.id, registration: job.registration }, viewer);
	return inspection.visible ? (job.resultText ?? "") : "";
}
