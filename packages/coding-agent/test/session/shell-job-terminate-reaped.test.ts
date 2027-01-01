import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Shell } from "@oh-my-pi/pi-natives";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { shellJobController } from "@oh-my-pi/pi-coding-agent/exec/shell-job-controller";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

function exists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function launchOf(manager: AsyncJobManager, toolCallId: string) {
	return {
		manager,
		ownerId: "Main",
		sessionId: "terminate",
		toolCallId,
		cwd: process.cwd(),
		startedAt: Date.now(),
		timeout: { kind: "omitted" },
		strictScope: false,
		lifecycle: "interactive",
	} as const;
}

// A session's end terminates the shell jobs it leaves running (`ShellJobController.terminate`) and then expects
// none of their programs left. A job settles once its shell is done with its programs, which can be before they are
// gone: the program a `nohup` runs can settle its job between its exit and its reap, so for a moment it is still
// there (a zombie answers `kill(pid, 0)`), and one that ignores TERM lives on until the KILL after the grace.
describe.skipIf(process.platform === "win32")("ShellJobController.terminate", () => {
	it("returns once the programs of the jobs it cancelled are gone", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const shell = new Shell();
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const controller = shellJobController(manager);
		const left: number[] = [];
		try {
			for (let round = 0; round < 500; round++) {
				const launch = launchOf(manager, `launch-${round}`);
				const admission = controller.admit(shell, launch);
				const { jobs } = await shell.run({ command: "nohup /bin/sleep 120 >/dev/null 2>&1 &", observeJobs: true });
				controller.publish(shell, jobs, launch, admission);
				const pid = jobs[0]?.pid;
				if (pid === undefined) throw new Error(`round ${round}: the job has no pid`);
				await controller.terminate({ ownerId: "Main" });
				if (exists(pid)) left.push(pid);
			}
			// Before the fix, 5 to 15 of the 500 were left.
			expect(left).toEqual([]);
		} finally {
			for (const pid of left) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
			await manager.dispose();
		}
	}, 120_000);

	it("returns once a nohup program that ignores TERM is killed after the grace", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terminate-"));
		const ready = path.join(dir, "ready");
		const shell = new Shell();
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const controller = shellJobController(manager);
		let pid: number | undefined;
		try {
			const launch = launchOf(manager, "launch-trap");
			const admission = controller.admit(shell, launch);
			// The program writes its pid once its trap is set, so the TERM comes after the trap. It is an outside
			// process that gives no event to await, so the test looks for the file.
			const { jobs } = await shell.run({
				command: `nohup /bin/sh -c 'trap "" TERM; echo $$ >"$1.tmp"; mv "$1.tmp" "$1"; exec /bin/sleep 120' sh '${ready}' >/dev/null 2>&1 &`,
				observeJobs: true,
			});
			controller.publish(shell, jobs, launch, admission);
			const deadline = Date.now() + 5_000;
			while (!fs.existsSync(ready)) {
				if (Date.now() > deadline) throw new Error("the program never set its trap");
				await Bun.sleep(5);
			}
			pid = Number(fs.readFileSync(ready, "utf8").trim());
			await controller.terminate({ ownerId: "Main" });
			expect(exists(pid)).toBe(false);
		} finally {
			if (pid !== undefined && exists(pid)) process.kill(pid, "SIGKILL");
			await manager.dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
