<<<<<<< HEAD
import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../src/async/job-manager";
import { Settings } from "../src/config/settings";
import { releaseShellSessions } from "../src/exec/bash-executor";
import { BashTool } from "../src/tools/bash";
||||||| 571236a1085b
import { expect, it } from "bun:test";
=======
import { afterEach, expect, it } from "bun:test";
>>>>>>> 899836acd5f0
import * as path from "node:path";

const PROBE_PATH = path.join(import.meta.dir, "fixtures", "bash-autobg-exit-probe.ts");
const PROBE_THRESHOLD_MS = 30_000;
let probe: Bun.Subprocess | undefined;

<<<<<<< HEAD
it("publishes the children of a promoted command before reporting its exit", async () => {
	const dir = TempDir.createSync("omp-timed-job-");
	const manager = new AsyncJobManager({});
	try {
		const tool = new BashTool({
			cwd: dir.path(),
			getSessionFile: () => null,
			getSessionId: () => dir.path(),
			getSessionSpawns: () => "*",
			hasUI: false,
			settings: Settings.isolated(),
			asyncJobManager: manager,
		});
		const result = await tool.execute("promoted", {
			command: "until test -e release; do sleep 0.02; done; sleep 20 & echo started",
			timeout: 1.5,
		});
		const id = result.details?.async?.jobId;
		if (!id) throw new Error("expected timer promotion");
		const parent = manager.getJob(id);
		if (!parent) throw new Error("missing command job");
		await Bun.write(dir.join("release"), "");
		await parent.promise;
		const child = manager.getAllJobs().find(job => job.origin === "shellChild");
		if (!child) throw new Error("missing promoted child");
		expect(parent.status).toBe("completed");
		expect(parent.resultText).toContain(`proc://${child.id}`);
		expect(child.id).not.toBe(id);
		expect(child.holdsRun).toBe(false); // Even a finite shell child does not hold a headless final answer.
	} finally {
		manager.cancelAll();
		await manager.dispose();
		releaseShellSessions(dir.path());
		await dir.remove();
	}
});

it("does not keep the event loop alive after a fast bash command completes (#7235)", async () => {
	const start = performance.now();
	const { exitCode, stdout, stderr } = await runBun([probe], path.resolve(import.meta.dir, "../../.."));
	expect(exitCode, stderr).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ done: true, output: "hi" });
	// A leaked auto-background timer keeps the process alive for the entire foreground window.
	expect(performance.now() - start).toBeLessThan(15_000);
}, 32_000);
||||||| 571236a1085b
it("does not keep the event loop alive after a fast bash command completes (#7235)", async () => {
	const start = performance.now();
	const { exitCode, stdout, stderr } = await runBun([probe], path.resolve(import.meta.dir, "../../.."));
	expect(exitCode, stderr).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ done: true, output: "hi" });
	// A leaked auto-background timer keeps the process alive for 30 seconds.
	expect(performance.now() - start).toBeLessThan(15_000);
}, 32_000);
=======
afterEach(() => {
	if (probe?.exitCode === null && probe.signalCode === null) probe.kill("SIGKILL");
	probe = undefined;
});

it(
	"does not keep the event loop alive after a fast bash command completes (#7235)",
	async () => {
		// Only the exit matters. The test timeout equals the threshold, so a retained timer fails
		// without imposing a shorter startup deadline on a loaded host.
		const child = Bun.spawn([process.execPath, PROBE_PATH], {
			cwd: path.resolve(import.meta.dir, "../../.."),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		probe = child;
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);
		expect(JSON.parse(stdout)).toEqual({ done: true, output: "hi" });
	},
	PROBE_THRESHOLD_MS,
);
>>>>>>> 899836acd5f0
