import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import { executeShell } from "../native/index.js";

const addonUrl = new URL("../native/index.js", import.meta.url).href;

// Caps in crates/natives: the napi runtime's scheduler workers (lib.rs), the filesystem runtime
// (task/native.rs) and Rayon's global pool (lib.rs).
const SCHEDULER_WORKERS = 64;
const FS_WORKERS = 64;
const RAYON_THREADS = 16;
// Threads outside those pools: Bun's own (main, its pool, JIT, allocator), and the few blocking-pool
// threads the probe's shell call and walk start on demand. Uncapped Rayon threads take the main
// thread's name, so only a bound on the total catches them.
const OTHER_THREADS = 24;

// A fresh process loads the addon, makes every pool start (an async native call for the scheduler, a
// glob for the filesystem runtime, a parallel token count for Rayon), and prints its threads by name.
const probe = `
import * as fs from "node:fs";
import { countTokens, Encoding, executeShell, glob } from ${JSON.stringify(addonUrl)};
await Promise.all([
	glob({ pattern: "**/*.ts", path: ${JSON.stringify(import.meta.dir)} }),
	executeShell({ command: "true" }),
]);
countTokens(Array.from({ length: 64 }, (_, i) => "token text ".repeat(200) + i), Encoding.O200kBase);
const names = {};
for (const task of fs.readdirSync("/proc/self/task")) {
	const name = fs.readFileSync("/proc/self/task/" + task + "/comm", "utf8").trim();
	names[name] = (names[name] ?? 0) + 1;
}
console.log(JSON.stringify(names));
`;

// Runs the probe in a child whose pool variables are `vars` only, and returns its threads by name.
async function probeThreads(vars: Record<string, string> = {}): Promise<Record<string, number>> {
	const env: Record<string, string> = { ...vars };
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "TOKIO_WORKER_THREADS" && key !== "RAYON_NUM_THREADS") env[key] ??= value;
	}
	const child = Bun.spawn([process.execPath, "-e", probe], { env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(code, err).toBe(0);
	return JSON.parse(out.trim().split("\n").at(-1)!) as Record<string, number>;
}

function rayonThreads(names: Record<string, number>): number {
	return Object.entries(names)
		.filter(([name]) => name.startsWith("pi-rayon-"))
		.reduce((sum, [, n]) => sum + n, 0);
}

// The defect is one thread per CPU, so on a host with no more CPUs than a cap these bounds cannot fail.
describe.skipIf(process.platform !== "linux")("native thread pools", () => {
	it("stay at their caps however many CPUs the host has", async () => {
		const names = await probeThreads();
		const cpus = os.availableParallelism();
		const scheduler = Math.min(cpus, SCHEDULER_WORKERS);
		const fs = Math.min(cpus, FS_WORKERS);
		const rayon = Math.min(cpus, RAYON_THREADS);
		// Scheduler workers and blocking-pool threads share the name.
		expect(names["tokio-rt-worker"] ?? 0).toBeLessThanOrEqual(scheduler + OTHER_THREADS);
		expect(names["pi-fs-worker"] ?? 0).toBeLessThanOrEqual(fs);
		const total = Object.values(names).reduce((sum, n) => sum + n, 0);
		expect(total).toBeLessThanOrEqual(scheduler + fs + rayon + OTHER_THREADS);
	});

	// Tokio and Rayon read these variables for their own default sizes. A count set there still wins over
	// the caps, as it won over the one-per-CPU defaults: a test that needs a small filesystem runtime sets
	// TOKIO_WORKER_THREADS.
	it("take an explicit TOKIO_WORKER_THREADS and RAYON_NUM_THREADS over their caps", async () => {
		const names = await probeThreads({ TOKIO_WORKER_THREADS: "3", RAYON_NUM_THREADS: "5" });
		expect(names["pi-fs-worker"] ?? 0).toBe(3);
		expect(rayonThreads(names)).toBe(5);
		// Scheduler workers and blocking-pool threads share the name, so bound the scheduler from above.
		expect(names["tokio-rt-worker"] ?? 0).toBeLessThanOrEqual(3 + OTHER_THREADS);
	});

	// A zero is not a count: Tokio's builder panics on zero workers. It falls back to the capped default.
	it("ignore a zero TOKIO_WORKER_THREADS and RAYON_NUM_THREADS", async () => {
		const names = await probeThreads({ TOKIO_WORKER_THREADS: "0", RAYON_NUM_THREADS: "0" });
		const cpus = os.availableParallelism();
		expect(names["pi-fs-worker"] ?? 0).toBe(Math.min(cpus, FS_WORKERS));
		expect(rayonThreads(names)).toBe(Math.min(cpus, RAYON_THREADS));
	});

	// Each builtin stage holds a blocking-pool thread for its whole run. With `head` last, `head` sees no
	// byte until every stage before it runs, so a cap on that pool below the pipeline's length stalls the
	// pipeline until its timeout. The builtins are switched on for the session and checked, so the case
	// cannot pass by running the system's programs.
	it("leave the blocking pool large enough for a long builtin pipeline", async () => {
		const pipeline = ["yes", ...Array<string>(100).fill("cat"), "head -n 1"].join(" | ");
		const output: string[] = [];
		const result = await executeShell(
			{
				command: `type -t yes cat head; ${pipeline}`,
				sessionEnv: { PI_DISABLE_UUTILS_BUILTINS: "0" },
				timeoutMs: 20_000,
			},
			(error: Error | null, chunk: string) => {
				if (!error) output.push(chunk);
			},
		);
		expect(result.timedOut).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(output.join("").trim().split("\n")).toEqual(["builtin", "builtin", "builtin", "y"]);
	}, 30_000);
});
