// `wait` and a kill: the claim's payload goes into the snapshot, and the snapshot's lines render it.
export function snapshotJobs(manager: Manager, rows: AsyncJob[], viewer: ResultViewer): JobSnapshot[] {
	return rows.map(row => {
		const claim = manager.claimResult(
			{ id: row.id, registration: row.registration },
			{ route: "snapshot", ...viewer },
		);
		const payload = claim.won ? claim.payload : undefined;
		return {
			id: row.id,
			status: row.status,
			...(payload?.text ? { resultText: payload.text } : {}),
			...(payload?.error ? { errorText: payload.error } : {}),
			...(payload?.structured ? { structured: payload.structured } : {}),
		};
	});
}

export function buildJobResult(snapshot: JobSnapshot[], lines: string[]): void {
	for (const j of snapshot) {
		if (j.resultText) {
			lines.push("```", j.resultText, "```");
		}
		if (j.errorText) {
			lines.push(`Error: ${j.errorText}`);
		}
		if (j.structured) {
			const hasData = Object.hasOwn(j.structured, "data");
			let header = `Structured output: ${structuredStatusLabel(j.structured.status)}`;
			if (j.structured.error) header += `: ${j.structured.error}`;
			if (hasData) header += `; full payload at agent://${j.agentUrlId}`;
			lines.push(header);
			if (j.structured.status !== "valid") {
				const block = renderStructuredJson(j.structured);
				if (block) lines.push("```json", block, "```");
			}
		}
	}
}
