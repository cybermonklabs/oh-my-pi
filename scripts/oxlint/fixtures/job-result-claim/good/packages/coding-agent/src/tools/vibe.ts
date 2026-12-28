// `vibe_wait` renders each settled entry, whose text the vibe runtime took from its claim's payload.
export function renderSettled(entry: { id: string; status: string; resultText: string }): string[] {
	return [`## \`${entry.id}\` — ${entry.status}`, entry.resultText, ""];
}
