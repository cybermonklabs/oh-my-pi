import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { setToolNice, setToolOomScore, TOOL_NICE, toolShellScript } from "../src/oom-score";
import { BELOW_TOOL_NICE, SHELL_AND_CHILD_NICE, threadNices } from "./helpers/tool-process";

// Failure mode: a tool process whose OOM adjustment the write cannot change fails to start, where it should run with
// the value it has. The writes go to files of a temporary directory in place of `/proc/self/oom_score_adj`.
describe.skipIf(process.platform !== "linux")("setToolOomScore", () => {
	// Root writes a read-only file all the same.
	it.skipIf(process.getuid?.() === 0)("leaves the value and goes on where the file is read-only", () => {
		using dir = TempDir.createSync("@omp-oom-score-");
		const score = dir.join("oom_score_adj");
		fs.writeFileSync(score, "0\n");
		fs.chmodSync(score, 0o444);
		expect(() => setToolOomScore(score)).not.toThrow();
		expect(fs.readFileSync(score, "utf8")).toBe("0\n");
	});

	it("leaves the value and goes on where the path is no file it can write", () => {
		using dir = TempDir.createSync("@omp-oom-score-");
		const directory = dir.join("oom_score_adj");
		fs.mkdirSync(directory);
		expect(() => setToolOomScore(directory)).not.toThrow();
		expect(fs.statSync(directory).isDirectory()).toBe(true);
		const missing = dir.join("missing", "oom_score_adj");
		expect(() => setToolOomScore(missing)).not.toThrow();
		expect(fs.existsSync(missing)).toBe(false);
	});
});

describe.skipIf(!BELOW_TOOL_NICE)("the nice value of tool processes", () => {
	// Failure mode: the shell that reads the user's rc files for a snapshot, which Oh My Pi waits for under a
	// deadline, runs at the tool nice value and misses it beside busy CPUs; or what its script starts does. A PTY shell gets its
	// nice value from its spawn, not from `toolShellScript`.
	it("toolShellScript runs the shell and its child at the caller's nice value", () => {
		const before = os.getPriority();
		const result = Bun.spawnSync(["/bin/sh", "-c", toolShellScript(SHELL_AND_CHILD_NICE)]);
		expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
		expect(result.stdout.toString()).toBe(`${before}\n${before}\n`);
	});

	// Failure mode: a tool process spawned without a way to set its nice value before its exec (the direct spawn
	// `spawnToolProcess` falls back to) keeps some of its threads at Oh My Pi's nice value; or the call sets this
	// process's. The child starts a Worker first, so it has threads besides its main one.
	it("setToolNice sets every thread of a child process to the tool nice value, and none of this process", async () => {
		const before = os.getPriority();
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				[
					'const worker = new Worker(URL.createObjectURL(new Blob(["postMessage(0)"])));',
					'worker.addEventListener("message", () => console.log("online"), { once: true });',
					"for await (const _ of Bun.stdin.stream());",
					"worker.terminate();",
				].join("\n"),
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		try {
			const reader = child.stdout.getReader();
			const online = await reader.read();
			expect(new TextDecoder().decode(online.value)).toBe("online\n");
			const unset = threadNices(child.pid);
			setToolNice(child.pid);
			const set = threadNices(child.pid);
			// More than one thread, none of them at the value before the call: the call set each one.
			expect(unset.length).toBeGreaterThan(1);
			expect(unset.filter(nice => nice === TOOL_NICE)).toEqual([]);
			expect(set.filter(nice => nice !== TOOL_NICE)).toEqual([]);
			expect(threadNices().filter(nice => nice !== before)).toEqual([]);
		} finally {
			child.stdin.end();
			await child.exited;
		}
	});

	// Failure mode: a tool process that does not exec (the JS kernel) keeps some of its threads at Oh My Pi's nice
	// value, which compete with Oh My Pi's own; or the call sets this process's. Linux sets a nice value per thread:
	// the child starts a Worker first, so it has threads besides the one that calls `setToolNice`.
	it("setToolNice sets every thread of the process that calls it to the tool nice value", async () => {
		const before = os.getPriority();
		using dir = TempDir.createSync("@omp-tool-nice-");
		const script = dir.join("nice.ts");
		await Bun.write(
			script,
			[
				'import * as fs from "node:fs";',
				`import { setToolNice } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "oom-score.ts"))};`,
				"// Field 19 of each thread's stat, counted after the name; a thread that ended since the listing is left out.",
				'const nices = () => fs.readdirSync("/proc/self/task").flatMap(task => {',
				"\tlet stat;",
				"\ttry {",
				'\t\tstat = fs.readFileSync("/proc/self/task/" + task + "/stat", "utf8");',
				"\t} catch (error) {",
				'\t\tif (error.code === "ENOENT" || error.code === "ESRCH") return [];',
				"\t\tthrow error;",
				"\t}",
				'\treturn [Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ")[16])];',
				"});",
				'const worker = new Worker(URL.createObjectURL(new Blob(["postMessage(0)"])));',
				"const online = Promise.withResolvers();",
				'worker.addEventListener("message", online.resolve, { once: true });',
				"await online.promise;",
				"const unset = nices();",
				"setToolNice();",
				"console.log(JSON.stringify({ unset, set: nices() }));",
				"worker.terminate();",
			].join("\n"),
		);
		const result = Bun.spawnSync([process.execPath, script], { cwd: dir.path() });
		expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
		const { unset, set } = JSON.parse(result.stdout.toString()) as { unset: number[]; set: number[] };
		// More than one thread in each sample, none of them at the value before the call: the call set each one.
		expect(unset.length).toBeGreaterThan(1);
		expect(set.length).toBeGreaterThan(1);
		expect(unset.filter(nice => nice === TOOL_NICE)).toEqual([]);
		expect(set.filter(nice => nice !== TOOL_NICE)).toEqual([]);
		expect(threadNices().filter(nice => nice !== before)).toEqual([]);
	});
});
