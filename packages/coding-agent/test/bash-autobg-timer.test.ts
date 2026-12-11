import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";

const PROBE_PATH = path.join(import.meta.dir, "fixtures", "bash-autobg-exit-probe.ts");
const PROBE_THRESHOLD_MS = 30_000;
let probe: Bun.Subprocess | undefined;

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
