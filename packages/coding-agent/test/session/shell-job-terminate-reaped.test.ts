import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Shell } from "@oh-my-pi/pi-natives";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { shellJobController } from "@oh-my-pi/pi-coding-agent/exec/shell-job-controller";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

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
		// Rounds whose program was still there as `terminate` returned. Each such program had its TERM, so it ends
		// of itself; the test never signals a pid, which could name another process once that program is reaped.
		const left: number[] = [];
		try {
			for (let round = 0; round < 500; round++) {
				const launch = launchOf(manager, `launch-${round}`);
				const admission = controller.admit(shell, launch);
				const { jobs } = await shell.run({ command: "nohup /bin/sleep 30 >/dev/null 2>&1 &", observeJobs: true });
				controller.publish(shell, jobs, launch, admission);
				const pid = jobs[0]?.pid;
				if (pid === undefined) throw new Error(`round ${round}: the job has no pid`);
				await controller.terminate({ ownerId: "Main" });
				if (exists(pid)) left.push(round);
			}
			// Before the fix, 5 to 15 of the 500 were left.
			expect(left).toEqual([]);
		} finally {
			// A job a failed round left running ends through its shell.
			await controller.terminate({ ownerId: "Main" });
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
			// Left by a failed run, it ends of itself within 30 s: the test never signals a pid.
			const { jobs } = await shell.run({
				command: `nohup /bin/sh -c 'trap "" TERM; echo $$ >"$1.tmp"; mv "$1.tmp" "$1"; exec /bin/sleep 30' sh '${ready}' >/dev/null 2>&1 &`,
				observeJobs: true,
			});
			controller.publish(shell, jobs, launch, admission);
			const deadline = performance.now() + 5_000;
			while (!fs.existsSync(ready)) {
				if (performance.now() > deadline) throw new Error("the program never set its trap");
				await Bun.sleep(5);
			}
			pid = Number(fs.readFileSync(ready, "utf8").trim());
			await controller.terminate({ ownerId: "Main" });
			expect(exists(pid)).toBe(false);
		} finally {
			await controller.terminate({ ownerId: "Main" });
			await manager.dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	it("returns within its time when a job's row does not finish, its programs gone", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const shell = new Shell();
		const manager = new AsyncJobManager({ backgroundLifecycle: "interactive" });
		const controller = shellJobController(manager);
		const saved = Promise.withResolvers<string | undefined>();
		try {
			// The row saves the job's output once the job settled, and that save never ends.
			const launch = { ...launchOf(manager, "launch-save"), saveArtifact: () => saved.promise };
			const admission = controller.admit(shell, launch);
			const { jobs } = await shell.run({
				command: "/bin/sh -c 'echo out; exec /bin/sleep 30' &",
				observeJobs: true,
			});
			controller.publish(shell, jobs, launch, admission);
			const [job] = jobs;
			if (!job) throw new Error("no job");
			// The output comes from an outside process, which gives no event to await.
			await waitFor(() => (shell.jobStreams(job.token)?.read(0)?.end ?? 0) > 0, "the job's output", 5_000);
			const started = performance.now();
			const finished = await controller.terminate({ ownerId: "Main" });
			const took = performance.now() - started;
			expect(finished).toBe(false);
			expect(took).toBeLessThan(5_000);
			expect(await shell.waitJobsGone([job.token], 0)).toBe(true);
		} finally {
			saved.resolve(undefined);
			await manager.dispose();
		}
	}, 30_000);
});
