/** Each request that carries no conversation text, by key: the one file that sends it, and what it sends. */
export const NO_CONVERSATION_REQUESTS = {
	// The commit message: { a brace in a comment }.
	"commit-message": {
		file: "packages/coding-agent/src/commit/message.ts",
		reason: "the staged diff and the commit template; " + "no conversation text",
	},
	tts: { file: "packages/coding-agent/src/tools/tts.ts", reason: `the text the tool speaks, "quoted" {}` },
} as const satisfies Record<string, { file: string; reason: string }>;
