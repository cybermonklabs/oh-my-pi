import type { AsyncJob, AsyncJobManagerApi, ResultViewer } from "../async/job-manager";

/** Reader probe (round 8): a new route that hands a settled job's result over without its claim. */
export function lastResultOf(manager: AsyncJobManagerApi, id: string): string | undefined {
	const row = manager.getJob(id);
	if (!row || row.status === "running") return undefined;
	const { resultText, errorText } = row;
	return resultText ?? errorText;
}

/** The same read through a computed member whose key is not a literal. */
export function resultByField(row: AsyncJob, field: "resultText" | "errorText" = "resultText"): string | undefined {
	return row[field];
}

/** An inspection from a file that is not a view: the method taken off the manager first. */
export function peekResult(manager: AsyncJobManagerApi, row: AsyncJob, viewer: ResultViewer) {
	const { inspectResult } = manager;
	return inspectResult.call(manager, { id: row.id, registration: row.registration }, viewer);
}
