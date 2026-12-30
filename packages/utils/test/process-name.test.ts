import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Contract (issue #6815): `setProcessName` must make the kernel-visible process
 * name (`/proc/self/comm`) match the requested name on Linux — not leave it as
 * `bun` the way a bare `process.title` assignment does under Bun.
 *
 * Runs in a subprocess so the test suite's own `comm` is never mutated.
 */

const MODULE = path.resolve(import.meta.dir, "../src/process-name.ts");

describe("setProcessName", () => {
	it.skipIf(os.platform() !== "linux")("sets /proc/self/comm on Linux", async () => {
		const probe = [
			`import { setProcessName } from ${JSON.stringify(MODULE)};`,
			`import * as fs from "node:fs";`,
			`setProcessName("omp-probe");`,
			`const comm = fs.readFileSync("/proc/self/comm", "utf8").trim();`,
			`process.stdout.write(JSON.stringify({ comm, title: process.title }));`,
		].join("\n");

		const result = await Bun.$`${process.execPath} -e ${probe}`.quiet();
		expect(result.exitCode).toBe(0);
		const report = JSON.parse(result.stdout.toString()) as { comm: string; title: string };
		// TASK_COMM_LEN caps comm at 15 chars; "omp-probe" fits whole.
		expect(report.comm).toBe("omp-probe");
		expect(report.title).toBe("omp-probe");
	});
});

/**
 * Contract: `setDefaultProcessName` names a process that has not named itself, and never replaces a name the process
 * gave itself with `setProcessName`, whichever of the two comes last. omp's worker dispatcher writes the generic name
 * while a helper that serves more than one session (`omp lsp mux`) names itself.
 */
describe("setDefaultProcessName", () => {
	/** Runs `calls` in a subprocess and returns its `comm`, `process.title` and the variable `extra` after them. */
	async function namesAfter(calls: string, extra?: string): Promise<Record<string, string>> {
		const probe = [
			`import { setDefaultProcessName, setProcessName } from ${JSON.stringify(MODULE)};`,
			`import * as fs from "node:fs";`,
			calls,
			`const comm = fs.readFileSync("/proc/self/comm", "utf8").trim();`,
			`process.stdout.write(JSON.stringify({ comm, title: process.title${extra ? `, ${extra}` : ""} }));`,
		].join("\n");
		const result = await Bun.$`${process.execPath} -e ${probe}`.quiet();
		expect(result.exitCode).toBe(0);
		return JSON.parse(result.stdout.toString()) as Record<string, string>;
	}

	it.skipIf(os.platform() !== "linux")("names a process that has not named itself", async () => {
		expect(await namesAfter(`setDefaultProcessName("omp-default");`)).toEqual({
			comm: "omp-default",
			title: "omp-default",
		});
	});

	it.skipIf(os.platform() !== "linux")("keeps the name a process gave itself when it comes after it", async () => {
		expect(await namesAfter(`setProcessName("omp lsp mux"); setDefaultProcessName("omp");`)).toEqual({
			comm: "omp lsp mux",
			title: "omp lsp mux",
		});
	});

	it.skipIf(os.platform() !== "linux")(
		"leaves the process's own name when a worker thread names itself",
		async () => {
			// The thread names only itself (`prctl` names the calling thread) and reports that name.
			const worker = [
				`import { setDefaultProcessName, setProcessName } from ${JSON.stringify(MODULE)};`,
				`import * as fs from "node:fs";`,
				`setProcessName("omp worker");`,
				`setDefaultProcessName("omp");`,
				`postMessage(fs.readFileSync("/proc/thread-self/comm", "utf8").trim());`,
			].join("\n");
			const calls = [
				`setProcessName("omp lsp mux");`,
				`const dir = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "omp-name-worker-"));`,
				`let thread;`,
				`try {`,
				`	const file = require("node:path").join(dir, "worker.ts");`,
				`	fs.writeFileSync(file, ${JSON.stringify(worker)});`,
				`	const w = new Worker(file);`,
				// A worker that neither posts nor errors would otherwise hold this probe open after `bun test`
				// has given up on it, leaving a process behind: one such orphan ran for 34 minutes.
				`	const { promise: named, resolve, reject } = Promise.withResolvers();`,
				`	w.addEventListener("message", event => resolve(event.data));`,
				`	w.addEventListener("error", event => reject(new Error(String(event.message))));`,
				`	const timer = setTimeout(() => reject(new Error("the worker thread reported no name in 10 s")), 10_000);`,
				`	thread = await named;`,
				`	clearTimeout(timer);`,
				`	await w.terminate();`,
				`} finally {`,
				`	fs.rmSync(dir, { recursive: true, force: true });`,
				`}`,
			].join("\n");
			expect(await namesAfter(calls, "thread")).toEqual({
				comm: "omp lsp mux",
				title: "omp lsp mux",
				thread: "omp worker",
			});
		},
		15_000,
	);

	it.skipIf(os.platform() !== "linux")("gives way to the name a process gives itself later", async () => {
		expect(await namesAfter(`setDefaultProcessName("omp"); setProcessName("omp lsp mux");`)).toEqual({
			comm: "omp lsp mux",
			title: "omp lsp mux",
		});
	});
});
