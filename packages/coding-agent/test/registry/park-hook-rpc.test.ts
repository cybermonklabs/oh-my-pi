/**
 * A park hook that belongs to a thread whose link has closed answers with a rejection, not a throw. The lifecycle
 * reads that rejection: left alone it reaches the process as an unhandled rejection, which ends a run under
 * `--unhandled-rejections=strict` and is reported against whatever ran next everywhere else.
 */
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

interface Report {
	workerCalls: number;
	proxy: boolean;
	rejected: string[];
	caught: string[];
	status: string;
}

async function run(mode: "catch" | "actual"): Promise<Report> {
	const fixture = fileURLToPath(new URL("./park-hook-rpc-fixture.ts", import.meta.url));
	const child = Bun.spawn([process.execPath, fixture, mode], { stdout: "pipe", stderr: "pipe" });
	const [out, err, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exit, err).toBe(0);
	const report = JSON.parse(out) as Report;
	// Without a callback that crossed the real link before it closed, the rows below hold for any code.
	expect(report, "UNKNOWN: no callback traversed the real RPC link before it closed").toMatchObject({
		workerCalls: 1,
		proxy: true,
		status: "parked",
	});
	return report;
}

test("a park hook of a closed thread leaves no unhandled rejection", async () => {
	// The control: the same call, with a catch of its own, is read by that catch and reaches nothing else.
	const control = await run("catch");
	expect(control.rejected).toEqual([]);
	expect(control.caught).toEqual([expect.stringContaining("worker exited")]);

	const hookAlone = await run("actual");
	expect(hookAlone.rejected).toEqual([]);
}, 60_000);
