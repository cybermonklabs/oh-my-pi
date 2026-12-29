// grow-session.ts <tree> <session file> [messages]: makes a stored session a long one that was compacted, with the
// tree's own SessionManager: 18 (or that many) messages of 64 KiB, a compaction that keeps the last of them, and one message after it.
// Prints whether a reopen of the file leaves the entries before the cut unread, which is what a revive meets.
const [tree, file, count = "18"] = process.argv.slice(2);
if (!tree || !file) throw new Error("usage: grow-session.ts <tree> <session file>");
const { SessionManager } = await import(`${tree}/packages/coding-agent/src/session/session-manager.ts`);
const manager = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
await manager.loadHistory();
let timestamp = Date.now();
let kept = "";
for (let n = 0; n < Number(count); n++) {
	const text = `BEFORE-THE-CUT-${n} ${"x".repeat(64 * 1024)}`;
	kept = manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: timestamp++ });
}
manager.appendCompaction("SUMMARY-OF-THE-BULK", undefined, kept, 1000);
manager.appendMessage({ role: "user", content: [{ type: "text", text: "AFTER-THE-CUT" }], timestamp: timestamp++ });
await manager.flush();
await manager.close();
const reopened = await SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true, throwIfMissing: true });
console.log(JSON.stringify({ "a reopen has all entries": reopened.isHistoryLoaded() }));
await reopened.close();
