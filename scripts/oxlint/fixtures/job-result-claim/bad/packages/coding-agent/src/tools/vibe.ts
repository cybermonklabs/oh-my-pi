// `vibe_wait` renders each settled entry's text from a copy here, not from `entry.resultText`, the one read listed.
export function renderSettled(entry: { id: string; text: string }): string {
	return `## ${entry.id}\n${entry.text}`;
}
