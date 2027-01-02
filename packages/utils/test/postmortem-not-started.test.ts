/**
 * `onNotStarted` tells an `afterOthers` callback's owner that the process ends before the callback started, with the
 * exit's reason, once. Where a signal joined a keep-alive cleanup, the reason is the signal's, not the keep-alive
 * pass's `manual`, for a callback that pass would have run and for an `exitOnly` one it skips. The control: a
 * keep-alive cleanup that ends at its deadline with no exit joined ends nothing, so the callback runs in a later
 * pass and nothing is told.
 */
import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const postmortemModuleUrl = pathToFileURL(join(import.meta.dir, "../src/index.ts")).href;
const onWindows = process.platform === "win32";

/** Runs `source` in a fresh Bun with postmortem's process handlers installed; `step(ms)` advances fake timers. */
async function runProbe(source: string): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
	const root = await mkdtemp(join(tmpdir(), "omp-postmortem-not-started-"));
	const probePath = join(root, "probe.ts");
	try {
		await Bun.write(
			probePath,
			`import * as fs from "node:fs";
import { vi } from "bun:test";
import { postmortem } from "${postmortemModuleUrl}";
postmortem.installProcessHandlers();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const step = async (ms: number) => { await flush(); vi.advanceTimersByTime(ms); await flush(); };
${source}`,
		);
		const proc = Bun.spawn([process.execPath, probePath], {
			cwd: process.cwd(),
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, OMP_AGENT_DIR: join(root, "agent") },
		});
		// A regression can hang the child; the watchdog bounds the fixture without slowing green runs.
		const watchdog = Bun.sleep(15_000).then(() => {
			proc.kill();
			return -999;
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			Promise.race([proc.exited, watchdog]),
		]);
		return { exitCode, stdout, stderr };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

it("control: a keep-alive cleanup that ends at its deadline with no exit tells nothing, and a later pass runs the callback", async () => {
	const result = await runProbe(`vi.useFakeTimers();
const told = [];
const order = [];
const hold = Promise.withResolvers();
postmortem.register("hold", () => hold.promise);
postmortem.register("last", () => { order.push("last"); }, { afterOthers: true, onNotStarted: reason => { told.push(reason); } });
const pass = postmortem.cleanup();
await step(10_000); await step(1);
await pass;
hold.resolve(); await flush();
await postmortem.cleanup();
console.log("NOT-STARTED " + JSON.stringify({ told, order }));
// The probe ends here, as a CLI does: a handle left open would keep the child alive until the watchdog.
process.exit(0);`);
	expect(result.exitCode, result.stderr).toBe(0);
	const line = result.stdout.split("\n").find(text => text.startsWith("NOT-STARTED "));
	expect(JSON.parse(line?.slice("NOT-STARTED ".length) ?? "null")).toEqual({ told: [], order: ["last"] });
});

for (const exitOnly of [false, true]) {
	it.skipIf(onWindows)(
		`${exitOnly ? "an exitOnly" : "an"} afterOthers callback a SIGTERM-joined keep-alive cleanup never started is told once, with sigterm`,
		async () => {
			const result = await runProbe(`// A real handle holds the loop until the signal path exits; fake timers cannot.
const keep = setInterval(() => {}, 60_000);
vi.useFakeTimers();
const hold = Promise.withResolvers();
postmortem.register("hold", () => hold.promise);
postmortem.register("last", () => { fs.writeSync(1, "ran\\n"); }, {
	afterOthers: true,
	exitOnly: ${exitOnly},
	onNotStarted: reason => { fs.writeSync(1, "told:" + reason + "\\n"); },
});
void postmortem.cleanup();
// postmortem's own SIGTERM listener runs first: once this one fires, the signal has joined the running pass.
const joined = Promise.withResolvers();
process.once("SIGTERM", () => joined.resolve());
process.kill(process.pid, "SIGTERM");
await joined.promise;
await step(10_000); await step(1);
await Promise.withResolvers().promise;`);
			expect(result.exitCode, result.stderr).toBe(143);
			const lines = result.stdout.split("\n").filter(text => text === "ran" || text.startsWith("told:"));
			expect(lines).toEqual(["told:sigterm"]);
		},
		20_000,
	);
}
