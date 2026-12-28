// `vibe_wait` renders each settled entry, whose text the vibe runtime took from its claim's payload.
export class VibeWaitTool {
	async execute(outcome: VibeWaitOutcome): Promise<string[]> {
		const lines: string[] = [];
		for (const entry of outcome.settled) {
			lines.push(`## \`${entry.id}\` — ${entry.status}`, entry.resultText, "");
		}
		return lines;
	}
}
