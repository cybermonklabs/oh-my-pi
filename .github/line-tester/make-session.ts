// make-session.ts <tree> <cwd> <turns> <rows of a reply>: a stored session of `turns` exchanges for `omp --continue` in
// <cwd>, written by the tree's own SessionManager. Row n of reply t reads `row-t-n`, so a reader can count each once.
const [tree, cwd, turns, rows] = process.argv.slice(2);
if (!tree || !cwd || !turns || !rows) throw new Error("usage: make-session.ts <tree> <cwd> <turns> <rows>");
const { SessionManager } = await import(`${tree}/packages/coding-agent/src/session/session-manager.ts`);
const manager = SessionManager.create(cwd);
const usage = {
	input: 10,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 20,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
let timestamp = Date.now() - 3_600_000;
for (let t = 0; t < Number(turns); t++) {
	manager.appendMessage({ role: "user", content: [{ type: "text", text: `question-${t}` }], timestamp: timestamp++ });
	const text = Array.from({ length: Number(rows) }, (_, n) => `- row-${t}-${n} the quick brown fox jumps over it`).join("\n");
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "fake",
		model: "m",
		usage,
		stopReason: "stop",
		timestamp: timestamp++,
	});
}
await manager.flush();
console.log(manager.getSessionFile());
await manager.close();
