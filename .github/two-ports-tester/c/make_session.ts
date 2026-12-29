// bun make_session.ts <tree> <cwd> <session dir> <rounds>: a session with a to-do list before one compaction near its
// end, written by the tree's own SessionManager. After the generator the branch's author used, with the number of
// rounds as an argument. Prints {"id","file"}.
const [tree, cwd, dir, rounds] = process.argv.slice(2) as [string, string, string, string];
// The tree under test is an argument, so its modules can only be imported by a path built at run time.
const { SessionManager } = await import(`${tree}/packages/coding-agent/src/session/session-manager.ts`);
const { FileSessionStorage } = await import(`${tree}/packages/coding-agent/src/session/session-storage.ts`);
const { assistant, user, toolResult } = await import(`${tree}/packages/coding-agent/test/session/resume-tail-fixture.ts`);
const manager = SessionManager.create(cwd, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
manager.appendModelChange("anthropic/claude-opus-5-5");
manager.appendMessage(user("first request, before the compaction"));
manager.appendMessage(
	toolResult("todo", { op: "replace", phases: [{ name: "Build", tasks: [{ content: "Wire setup", status: "pending" }] }] }),
);
manager.appendMessage(assistant("first answer", "anthropic"));
for (let n = 0; n < Number(rounds); n++) {
	manager.appendMessage(user(`request ${n} ${"older text ".repeat(300)}`));
	manager.appendMessage(assistant(`answer ${n} ${"older reply ".repeat(300)}`, "anthropic"));
}
const kept = manager.appendMessage(user("a request the compaction keeps"));
manager.appendMessage(assistant("the reply it keeps", "anthropic"));
manager.appendCompaction("a summary of the older work", undefined, kept, 1000);
manager.appendMessage(user("a request after the compaction"));
manager.appendMessage(assistant("the last reply", "anthropic"));
await manager.close();
console.log(JSON.stringify({ id: manager.getSessionId(), file: manager.getSessionFile() }));
