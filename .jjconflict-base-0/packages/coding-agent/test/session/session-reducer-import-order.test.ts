import { expect, it } from "bun:test";

const imports = {
	context: 'import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";',
	manager: 'import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";',
	reducers: 'import "@oh-my-pi/pi-coding-agent/session/session-reducers";',
	record: 'import "@oh-my-pi/pi-coding-agent/session/resume-record";',
};

for (const order of [
	["context", "manager"],
	["reducers", "context", "manager"],
	["record", "context", "manager"],
	["manager", "context"],
] as const) {
	it(`imports ${order.join(" then ")} in a fresh process and restores compacted context`, async () => {
		const source = `${order.map(key => imports[key]).join("\n")}
			const session = SessionManager.inMemory();
			session.appendModelChange("anthropic/claude-sonnet-4-5");
			session.appendMessage({ role: "user", content: "older request", timestamp: 123 });
			const keep = session.appendMessage({ role: "user", content: "kept request", timestamp: 124 });
			session.appendCompaction("remember the older request", undefined, keep, 100);
			process.stdout.write(JSON.stringify({
				resumed: session.buildSessionContext(),
				full: buildSessionContext(session.getEntries(), session.getLeafId()),
			}));
			await session.close();
		`;
		const child = Bun.spawn([process.execPath, "-e", source], {
			cwd: `${import.meta.dir}/../..`,
			env: process.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exit, stderr).toBe(0);
		const result = JSON.parse(stdout);
		expect(result.resumed).toEqual(result.full);
		expect(JSON.stringify(result.resumed.messages)).toContain("kept request");
		expect(JSON.stringify(result.resumed.messages)).toContain("remember the older request");
	}, 30_000);
}
