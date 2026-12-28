// The snapshot's lines: a settled job's result only from the payload its claim returned.
export function renderResult(j: JobSnapshot, lines: string[]): void {
	if (j.resultText) {
		lines.push("```", j.resultText, "```");
	}
	if (j.errorText) {
		lines.push(`Error: ${j.errorText}`);
	}
}

export function snapshotOf(manager: Manager, row: AsyncJob, viewer: ResultViewer): JobSnapshot {
	const inspection = manager.inspectResult({ id: row.id, registration: row.registration }, viewer);
	return { id: row.id, status: row.status, resultText: inspection.visible ? row.resultText : undefined };
}
