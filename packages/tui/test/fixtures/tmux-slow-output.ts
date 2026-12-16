// Transport fixture for resize-tmux-sync.test.ts. Keep the pane alive between
// frames; split UTF-8 and escape sequences like a real backed-up PTY writer.
const directory = process.argv[2]!;
const writer = Bun.stdout.writer();

// First ask the pane's terminal (tmux) for DEC 2026 with DECRQM, as the TUI does,
// and record the reply: the test's rig tells the TUI the pane supports it, so the
// test checks the tmux under test does. A tmux without it does not answer.
process.stdin.setRawMode(true);
let reply = "";
const onReply = (chunk: Buffer) => {
	reply += chunk.toString("latin1");
};
process.stdin.on("data", onReply);
writer.write("\x1b[?2026$p");
await writer.flush();
for (const deadline = Date.now() + 2000; !reply.includes("$y") && Date.now() < deadline;) await Bun.sleep(10);
process.stdin.off("data", onReply);
process.stdin.setRawMode(false);
process.stdin.pause();
await Bun.write(`${directory}/decrqm`, reply);

for (let frame = 0; ; frame++) {
	const filename = `${directory}/${frame}.frame`;
	// A BunFile caches a missing stat, so polling requires a fresh handle.
	while (!(await Bun.file(filename).exists())) await Bun.sleep(10);
	const bytes = await Bun.file(filename).bytes();
	for (let offset = 0; offset < bytes.length; offset += 4096) {
		writer.write(bytes.subarray(offset, offset + 4096));
		await writer.flush();
		await Bun.sleep(30);
	}
	await Bun.write(`${directory}/${frame}.done`, "done");
}
