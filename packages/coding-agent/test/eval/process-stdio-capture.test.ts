import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { collectHooks, sharedJsRuntime } from "../helpers/codingagen-11";

describe("process.stdout/stderr capture in JS eval", () => {
	const rt = sharedJsRuntime("process-stdio-capture");

	// Concatenation with no separator proves writes pass through verbatim, with no added newline.
	it.each([
		["process.stdout.write('a'); process.stdout.write('b');", "ab"],
		["process.stderr.write('oops');", "oops"],
		["process.stdout.write(Buffer.from('héllo', 'utf8'));", "héllo"],
	])("routes %s into the cell output", async (code, expected) => {
		const { hooks, texts } = collectHooks();
		await rt().run(code, undefined, hooks);
		expect(texts.join("")).toBe(expected);
	});
});

// A fresh process lets the test distinguish real stdout from the guest's captured output.
// The tool hook stands for host RPC/print writers and starts work that outlives the run.
const hostWritesProbe = `
import { JsRuntime } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
const runText = [];
const lateGate = Promise.withResolvers();
const hooks = {
	onText: chunk => {
		runText.push(chunk);
	},
	onDisplay: () => {},
	callTool: async name => {
		const prelude = name === "__prelude__";
		process.stdout.write(prelude ? "HOST-WRITE-DURING-PRELUDE\\n" : "HOST-WRITE-DURING-TOOL\\n");
		if (!prelude) void lateGate.promise.then(() => process.stdout.write("HOST-WRITE-AFTER-RUN\\n"));
		return undefined;
	},
};
const runtime = new JsRuntime({ initialCwd: process.cwd(), sessionId: "host-writes" });
const value = await runtime.run(
	'await tool.read({ path: "x" }); await __omp_prelude__("probe", {}); process.stdout.write("GUEST-WRITE\\\\n"); return 7;',
	"host-writes.js",
	hooks,
);
process.stdout.write("CONTROL-WRITE-OUTSIDE-ANY-RUN\\n");
lateGate.resolve();
const drained = Promise.withResolvers();
setImmediate(drained.resolve);
await drained.promise;
runtime.dispose();
process.stderr.write("SUMMARY " + JSON.stringify({ value, runText }) + "\\n");
`;

// Dispose a runtime mid-call: the host writes after abandonment, then the guest tries a late write.
const abandonedHostWriteProbe = `
import { JsRuntime } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
const toolCalled = Promise.withResolvers();
const gate = Promise.withResolvers();
const guestDone = Promise.withResolvers();
const hooks = {
	onText: () => {},
	onDisplay: () => {},
	callTool: async () => {
		toolCalled.resolve();
		await gate.promise;
		process.stdout.write("HOST-WRITE-AFTER-ABANDON\\n");
		return undefined;
	},
};
globalThis.guestDone = outcome => guestDone.resolve(outcome);
const runtime = new JsRuntime({ initialCwd: process.cwd(), sessionId: "abandoned-host-write" });
const run = runtime
	.run(
		'await (async () => { let outcome = "returned"; try { await tool.read({ path: "x" }); } catch (error) { outcome = error.name; } process.stdout.write("GUEST-LATE-WRITE\\\\n"); guestDone(outcome); })();',
		"abandoned-host-write.js",
		hooks,
	)
	.catch(() => undefined);
await toolCalled.promise;
runtime.dispose();
gate.resolve();
const outcome = await guestDone.promise;
await run;
process.stdout.write("CONTROL-WRITE-OUTSIDE-ANY-RUN\\n");
process.stderr.write("SUMMARY " + JSON.stringify({ outcome }) + "\\n");
`;

describe("host writes during a run", () => {
	it("sends a tool call's host writes, and what that host code starts, to the process's stdout", async () => {
		const proc = Bun.spawn([process.execPath, "--eval", hostWritesProbe], {
			cwd: path.resolve(import.meta.dir, "../../../.."),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(exitCode, stderr).toBe(0);
		expect(stdout).toBe(
			[
				"HOST-WRITE-DURING-TOOL",
				"HOST-WRITE-DURING-PRELUDE",
				"CONTROL-WRITE-OUTSIDE-ANY-RUN",
				"HOST-WRITE-AFTER-RUN",
				"",
			].join("\n"),
		);
		// Guest writes still go to the run's output.
		const summary = stderr
			.split("\n")
			.find(line => line.startsWith("SUMMARY "))
			?.slice("SUMMARY ".length);
		expect(summary, stderr).toBeDefined();
		expect(JSON.parse(summary ?? "null")).toEqual({ value: 7, runText: ["GUEST-WRITE\n"] });
	});

	// Both run stores must be left, and the bridge must check the guest context again after returning.
	it("sends an abandoned run's host writes to stdout, drops its guest's, and refuses its code after the call", async () => {
		const proc = Bun.spawn([process.execPath, "--eval", abandonedHostWriteProbe], {
			cwd: path.resolve(import.meta.dir, "../../../.."),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(exitCode, stderr).toBe(0);
		expect(stdout).toBe(["HOST-WRITE-AFTER-ABANDON", "CONTROL-WRITE-OUTSIDE-ANY-RUN", ""].join("\n"));
		const summary = stderr
			.split("\n")
			.find(line => line.startsWith("SUMMARY "))
			?.slice("SUMMARY ".length);
		expect(summary, stderr).toBeDefined();
		expect(JSON.parse(summary ?? "null")).toEqual({ outcome: "AbortError" });
	});
});
