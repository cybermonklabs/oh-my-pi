/**
 * A launched browser leads its own process group. End the group too, including a child forked during shutdown
 * that outlives its parent outside the tree.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gracefulKillTreeOnce } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";

/** The live, non-zombie processes of group pgid and their command names. */
function groupMembers(pgid: number): { pid: number; comm: string }[] {
	const members: { pid: number; comm: string }[] = [];
	for (const entry of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		let stat: string;
		try {
			stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
		} catch {
			continue;
		}
		const end = stat.lastIndexOf(")");
		const fields = stat.slice(end + 2).split(" ");
		if (Number(fields[2]) !== pgid || fields[0] === "Z" || fields[0] === "X") continue;
		members.push({ pid: Number(entry), comm: stat.slice(stat.indexOf("(") + 1, end) });
	}
	return members;
}

/** Poll in real time: fake timers cannot advance child processes or their signal handlers. */
async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!done()) {
		if (Date.now() >= deadline) return false;
		await Bun.sleep(5);
	}
	return true;
}

describe.skipIf(process.platform !== "linux")("gracefulKillTreeOnce", () => {
	it("ends the child a browser process forks as it is ended", async () => {
		// A hung-browser stand-in: its helper starts a sleep on TERM, then exits and leaves the sleep under init.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-browser-kill-ready-"));
		const readyFile = path.join(dir, "ready");
		const browser = Bun.spawn(
			[
				"sh",
				"-c",
				`sh -c 'trap "sleep 1000 & exit" TERM; : > "$1"; while :; do sleep 0.05; done' sh "$1" & wait`,
				"sh",
				readyFile,
			],
			{ detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
		);
		const pgid = browser.pid;
		try {
			// The helper writes this only after it has installed its TERM trap.
			const ready = await waitFor(() => fs.existsSync(readyFile), 10_000);
			expect(ready).toBe(true);
			// The leader waits until the kill; if /proc cannot see it, the empty-group check would pass blindly.
			expect(groupMembers(pgid).some(member => member.pid === pgid)).toBe(true);

			await gracefulKillTreeOnce(browser.pid, 500);

			await waitFor(() => groupMembers(pgid).length === 0, 2_000);
			expect(groupMembers(pgid)).toEqual([]);
		} finally {
			try {
				process.kill(-pgid, "SIGKILL");
			} catch {}
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
