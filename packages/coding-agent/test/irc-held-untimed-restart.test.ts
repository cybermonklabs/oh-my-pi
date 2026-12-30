/**
 * Peer messages a subagent hands back after a route stop that names no end: each sender is told its message is
 * dropped, and after a SIGKILL the reopened subagent's next turn reads none of them, since the transcript marks them
 * dropped. Each process is a run of test/fixtures/irc-held-untimed-restart.ts.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "fixtures/irc-held-untimed-restart.ts");

/** Runs one fixture process under `root`; returns its exit code, its signal and its last JSON line. */
async function phase(root: string, args: string[]) {
	const child = Bun.spawn([process.execPath, fixture, ...args], {
		cwd: path.join(import.meta.dir, "../../.."),
		env: { ...process.env, HOME: path.join(root, "home"), PI_CODING_AGENT_DIR: path.join(root, "home/.omp/agent") },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, signal: child.signalCode, stderr, json: JSON.parse(stdout.trim().split("\n").at(-1) ?? "null") };
}

describe("a terminal undeliverable notice across restart", () => {
	it("does not recover a question the sender was told was dropped", async () => {
		using temp = TempDir.createSync("@irc-held-untimed-restart-");
		const root = temp.path();
		const hold = await phase(root, ["hold", root, "stop", "kill", "untimed"]);
		console.log("HOLD", JSON.stringify(hold));
		expect(hold.signal, hold.stderr).toBe("SIGKILL");
		expect(hold.json.stop).toBe("no_route");
		expect(hold.json.beforeExit.busHolds).toBe(false);
		expect(
			hold.json.notices.filter((notice: { body: string }) => notice.body.includes("The message is dropped")),
		).toHaveLength(2);
		const reopen = await phase(root, ["reopen", root, hold.json.journal]);
		console.log("REOPEN", JSON.stringify(reopen));
		expect(reopen.code, reopen.stderr).toBe(0);
		expect(reopen.json.fresh.sawFresh).toBe(true);
		expect(reopen.json.fresh.sawSecond).toBe(false);
	}, 120_000);
});
