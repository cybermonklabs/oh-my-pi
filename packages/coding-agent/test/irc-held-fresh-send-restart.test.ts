/**
 * A fresh peer message to a finished subagent whose earlier messages the IRC bus holds (its wake turn ended on a
 * `model_cooldown` route stop) gets the receipt `held`; then the omp process ends, by its exit or by SIGKILL, and a
 * new process reopens the subagent's transcript. Each process is a run of test/fixtures/irc-held-fresh-send-restart.ts.
 *
 * The bus reports `held` only once the subagent's transcript has the message on disk, so the reopened subagent's next
 * turn reads it.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "fixtures/irc-held-fresh-send-restart.ts");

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

describe("fresh messages accepted into a held batch", () => {
	for (const exit of ["release", "kill"]) {
		it(`keeps a message that received a held receipt across ${exit} and reopen`, async () => {
			using temp = TempDir.createSync("@irc-held-fresh-send-restart-");
			const root = temp.path();
			const hold = await phase(root, ["hold", root, "stop", exit]);
			console.log("HOLD", JSON.stringify(hold));
			if (exit === "kill") expect(hold.signal).toBe("SIGKILL");
			else expect(hold.code, hold.stderr).toBe(0);
			expect(hold.json.receipts).toEqual(["woken", "injected"]);
			expect(hold.json.stop).toBe("model_cooldown");
			expect(hold.json.newReceipt.outcome).toBe("held");
			expect(hold.json.freshBeforeExit.busHolds).toBe(true);
			const reopen = await phase(root, ["reopen", root, hold.json.journal]);
			console.log("REOPEN", JSON.stringify(reopen));
			expect(reopen.code, reopen.stderr).toBe(0);
			expect(reopen.json.pid).not.toBe(hold.json.pid);
			expect(reopen.json.fresh).toMatchObject({ sawSecond: true, sawFresh: true });
			expect(reopen.json.fresh.sawNew).toBe(true);
		}, 120_000);
	}
});
