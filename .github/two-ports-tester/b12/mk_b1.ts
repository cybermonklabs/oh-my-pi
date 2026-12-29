// mk_b1.ts <tree> <cwd> <dir> <big|small>: a stored session for case B1, written by the tree's own SessionManager.
// big: about 1.3 MiB of old turns (a resume reads a session of 1 MiB or more from its newest compaction's cut on), a
// compaction that keeps the last 25 of them, then one more turn. small: a few old turns and that last turn, no
// compaction. Prints the file and the ids of the last turn as JSON.
const [tree, cwd, dir, size] = process.argv.slice(2);
if (!tree || !cwd || !dir || (size !== "big" && size !== "small")) {
	throw new Error("usage: mk_b1.ts <tree> <cwd> <dir> <big|small>");
}
// The tree under test is chosen at run time (one checkout per CI job), so its module cannot be imported statically.
const { SessionManager } = await import(`${tree}/packages/coding-agent/src/session/session-manager.ts`);
const manager = SessionManager.create(cwd, dir);
const usage = {
	input: 10,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 20,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
let timestamp = Date.now() - 3_600_000;
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: timestamp++ });
const assistant = (text: string) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "fake",
	model: "m",
	usage,
	stopReason: "stop",
	timestamp: timestamp++,
});
const ids: string[] = [];
const target = size === "big" ? 1300 * 1024 : 16 * 1024;
let bytes = 0;
for (let n = 0; bytes < target || n % 2 === 1; n++) {
	const text = `B1-OLD-${n} ${"message text ".repeat(320)}`;
	bytes += text.length + 400;
	ids.push(manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text)));
}
if (size === "big") manager.appendCompaction("B1 SUMMARY of the old turns", undefined, ids.at(-25)!, 1000);
const lastQ = manager.appendMessage(user("B1-LASTTURN a request"));
const lastA = manager.appendMessage(assistant("B1-LASTTURN-ANSWER"));
await manager.ensureOnDisk?.();
await manager.flush();
const file = manager.getSessionFile();
await manager.close();
console.log(JSON.stringify({ file, lastQ, lastA, old: ids.length, bytes: Bun.file(file).size }));
