import type { AsyncJob, AsyncJobManagerApi, ResultViewer } from "../async/job-manager";

/** Reader probe (round 8): an inspection from a file that is not a view, the method taken off the manager first. */
export function peekResult(manager: AsyncJobManagerApi, row: AsyncJob, viewer: ResultViewer) {
	const { inspectResult } = manager;
	return inspectResult.call(manager, { id: row.id, registration: row.registration }, viewer);
}
