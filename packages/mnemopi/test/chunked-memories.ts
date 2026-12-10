/** Three memories too long to share a chunk: summarizeMemories() summarizes each alone, then reduces the three. */
export const CHUNKED_MEMORIES = ["alpha", "beta", "gamma"].map(tag => `${tag}: ${"a remembered detail ".repeat(120)}`);

/** The part of a chunked summary a prompt asks for: a memory's tag, or "reduction" for the summary of the chunks. */
export function summaryPart(prompt: string): string {
	if (prompt.includes("[chunked")) return "reduction";
	return /\b(alpha|beta|gamma):/.exec(prompt)?.[1] ?? "unknown";
}

/** The completion a summary prompt gets: its chunk's summary, or the final one. */
export function summaryReply(prompt: string): string {
	const part = summaryPart(prompt);
	return part === "reduction" ? "final summary" : `summary of ${part}`;
}
