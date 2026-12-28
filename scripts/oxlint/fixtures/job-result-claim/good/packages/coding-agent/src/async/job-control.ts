// `wait` and a kill: the claim's payload goes into the snapshot, and the snapshot's lines render it.
export function snapshotOf(manager: Manager, row: AsyncJob, viewer: ResultViewer): JobSnapshot {
	const claim = manager.claimResult({ id: row.id, registration: row.registration }, { route: "snapshot", ...viewer });
	const payload = claim.won ? claim.payload : undefined;
	return {
		id: row.id,
		status: row.status,
		...(payload?.text ? { resultText: payload.text } : {}),
		...(payload?.error ? { errorText: payload.error } : {}),
	};
}

export function renderResult(j: JobSnapshot, lines: string[]): void {
	if (j.resultText) {
		lines.push("```", j.resultText, "```");
	}
	if (j.errorText) {
		lines.push(`Error: ${j.errorText}`);
	}
}
