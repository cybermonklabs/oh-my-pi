// The jobs sheet shows a settled job's output through its inspection.
export function inspectAsyncJob(manager: Manager, job: AsyncJob, conversation: ResultViewer): string | undefined {
	const inspection = manager.inspectResult({ id: job.id, registration: job.registration }, conversation);
	return inspection.visible ? (inspection.payload.text ?? inspection.payload.error) : job.progressText;
}
