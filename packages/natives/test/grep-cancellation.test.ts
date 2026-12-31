import { expect, test } from "bun:test";
import { availableParallelism } from "node:os";
import * as path from "node:path";
import { evalScript, useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();
const nativeModule = new URL("../native/index.js", import.meta.url).href;

const difficult = "^(?:a|aa)+(?=[bc])c|^a+b(?=\\s+";

const cases = [
	["grep confirms candidate lines", `${difficult}a)`, "grep"],
	["grep finds no candidate line", `${difficult}z)`, "grep"],
	["grep retains PCRE2 backtracking verbs", `^ignore(*SKIP)(*FAIL)|${difficult}z)`, "grep"],
	["embedded rg on abort", `${difficult}a)`, "abort"],
	["embedded rg on timeout", `${difficult}a)`, "timeout"],
	["embedded rg on SIGPIPE", `^hit|${difficult}z)`, "pipe"],
	["embedded grep on abort", `(?m)${difficult}z)`, "gnu"],
] as const;

for (const [name, pattern, mode] of cases) {
	// The pipe fixture needs a second search worker while the output pipe is full.
	test.skipIf(process.platform !== "linux" || (mode === "pipe" && availableParallelism() < 2))(
		`releases the PCRE2 worker for ${name}`,
		() => checkCancellation(pattern, mode),
		7_000,
	);
}

async function checkCancellation(pattern: string, mode: (typeof cases)[number][2]) {
	const cwd = tempDir();
	const row = `${"a".repeat(23)}b\n`;
	await Bun.write(path.join(cwd, "repeated.log"), row.repeat(32_000));
	if (mode === "pipe") {
		await Bun.write(path.join(cwd, "logs/a-warm.log"), row.repeat(400));
		await Bun.write(path.join(cwd, "logs/b-fast.log"), "hit and flush the pipe\n".repeat(30_000));
		await Bun.write(path.join(cwd, "logs/c-slow.log"), row.repeat(32_000));
	}
	// Each subprocess has only this search's native workers to measure.
	// Linux task CPU time is in USER_HZ ticks (100 per second).
	const { exitCode, stdout, stderr } = await evalScript(
		`
import * as fs from "node:fs";
import { executeShell, grep } from ${JSON.stringify(nativeModule)};

const cwd = ${JSON.stringify(cwd)};
const file = cwd + "/repeated.log";
const pattern = ${JSON.stringify(pattern)};
const mode = ${JSON.stringify(mode)};

function workerTicks() {
	const rows = new Map();
	for (const tid of fs.readdirSync("/proc/self/task")) {
		try {
			const stat = fs.readFileSync("/proc/self/task/" + tid + "/stat", "utf8");
			const end = stat.lastIndexOf(")");
			if (!["(pi-fs-worker", "(tokio-rt-worker"].some(name => stat.slice(0, end).endsWith(name))) continue;
			rows.set(tid, Number(stat.slice(end + 2).split(" ")[11]));
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
	if (rows.size === 0) throw new Error("no filesystem workers observed");
	return rows;
}

async function waitForWorkerCpu(before, message) {
	const deadline = performance.now() + 2000;
	for (;;) {
		await Bun.sleep(30);
		if ([...workerTicks()].some(([tid, ticks]) => ticks - (before.get(tid) ?? 0) >= 10)) return;
		if (performance.now() >= deadline) throw new Error(message);
	}
}

const control = await grep({ pattern: "^a+b$", maxCount: 1, path: file });
if (control.matches[0]?.lineNumber !== 1) throw new Error("search control did not find the first line");
if (mode !== "grep") {
	let output = "";
	const utility = mode === "gnu" ? "grep" : "rg";
	const result = await executeShell({ command: "type -t " + utility }, (_, chunk) => { output += chunk; });
	if (result.exitCode !== 0 || output.trim() !== "builtin") throw new Error(utility + " was not a builtin: " + output);
}
if (mode === "pipe") {
	let output = "";
	const firstLine = Promise.withResolvers();
	const scan = executeShell({
		cwd,
		command: "set -o pipefail; rg -UP -j4 '" + pattern + "' logs | { head -n 1; while [[ ! -f .pipe-ready ]]; do sleep 0.02; done; }",
	}, (_, chunk) => {
		output += chunk;
		if (output.includes("\\n")) firstLine.resolve();
	});
	await Promise.race([firstLine.promise, scan.then(() => { throw new Error("pipe exited before its first line"); })]);
	// The warm file has finished and the producer's output is backpressured.
	// Wait for a worker to start the slow file before closing the reader.
	await waitForWorkerCpu(workerTicks(), "the parallel pipe search never consumed CPU");
	fs.writeFileSync(cwd + "/.pipe-ready", "");
	const result = await scan;
	if (result.exitCode !== 141 || output.trim() !== "logs/b-fast.log:hit and flush the pipe") {
		throw new Error("pipeline did not return on SIGPIPE: " + JSON.stringify({result, output}));
	}
} else {
	const controller = new AbortController();
	const before = workerTicks();
	const scan = mode === "grep"
		? grep({pattern, path: file, signal: controller.signal})
			.then(() => "grep resolved", error => String(error))
		: executeShell({
			cwd,
			command: (mode === "gnu" ? "grep -zPc " : "rg -UPc ") + "'" + pattern + "' repeated.log",
			signal: controller.signal,
			timeoutMs: mode === "timeout" ? 750 : undefined,
		}).then(result => result.timedOut ? "timed out" : result.cancelled ? "cancelled" : JSON.stringify(result));

	await waitForWorkerCpu(before, "grep never began consuming CPU");
	if (mode !== "timeout") controller.abort();
	const result = await scan;
	const expected = mode === "timeout" ? "timed out" : "cancelled";
	if (mode === "grep" ? !/^(?:AbortError|Error: Aborted\\b)/.test(result) : result !== expected) {
		throw new Error(result);
	}
}
// The regression is native CPU time after abort. A fake JavaScript clock
// cannot drive or observe the native worker.
await Bun.sleep(1000);
const start = workerTicks();
await Bun.sleep(500);
const ticks = [...workerTicks()].map(([tid, end]) => end - (start.get(tid) ?? 0));
console.log(Math.max(...ticks));
process.exit(0);
`,
		{ killAfterMs: 5_000 },
	);
	expect(exitCode, stderr).toBe(0);
	expect(stdout.trim()).toMatch(/^\d+$/);
	expect(Number(stdout)).toBeLessThan(10);
}
