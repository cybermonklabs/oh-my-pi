/**
 * A SIGKILL right after the IRC bus takes the hand-back of a route-stopped subagent: the peer message its bridge had
 * queued is in its transcript on disk, since the session hands messages to the bus only once its transcript has them,
 * and the reopened subagent's next turn reads it. Each process is a run of test/fixtures/irc-held-handback-kill.ts.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "fixtures/irc-held-handback-kill.ts");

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

describe("SIGKILL at the exact IRC bus hand-back boundary", () => {
	it("recovers the interrupt the bus has already accepted", async () => {
		using temp = TempDir.createSync("@irc-held-handback-kill-");
		const root = temp.path();
		const hold = await phase(root, ["hold", root, "stop", "kill", "at-handback"]);
		console.log("HOLD", JSON.stringify(hold));
		expect(hold.signal).toBe("SIGKILL");
		expect(hold.json.stop).toBe("model_cooldown");
		expect(hold.json.busHolds).toBe(true);
		expect(hold.json.bodies).toContain("SECOND-HELD-RESTART-QUESTION");
		const reopen = await phase(root, ["reopen", root, hold.json.journal]);
		console.log("REOPEN", JSON.stringify(reopen));
		expect(reopen.code, reopen.stderr).toBe(0);
		expect(reopen.json.pid).not.toBe(hold.json.pid);
		expect(reopen.json.fresh.sawFresh).toBe(true);
		expect(reopen.json.fresh.sawSecond).toBe(true);
	}, 120_000);
});
