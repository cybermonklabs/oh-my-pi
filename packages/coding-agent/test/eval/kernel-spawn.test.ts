import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ptree, TempDir } from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts, executeInVmContext } from "../../src/eval/js/context-manager";
import { runBoundedProbe } from "../../src/eval/probe";
import { checkPythonKernelAvailability, PythonKernel } from "../../src/eval/py/kernel";
import { consoleAttached, shouldDetachKernel, shouldHideKernelWindow } from "../../src/eval/py/spawn-options";
import {
	BELOW_TOOL_NICE,
	BELOW_TOOL_SCORE,
	BELOW_TOOL_SCORE_TIMEOUT_MS,
	belowToolScore,
	spawnFailure,
	threadNices,
} from "../../../utils/test/helpers/tool-process";
import { useInMemorySettings } from "../helpers/settings-test-state";

/** The timeout of a case that starts interpreters: their runs, and the cleanup that ends them. */
const RUN_TIMEOUT_MS = 20_000;

describe("shouldDetachKernel", () => {
	it("starts POSIX kernels in a new session", () => {
		expect(shouldDetachKernel("darwin")).toBe(true);
		expect(shouldDetachKernel("linux")).toBe(true);
	});

	it("leaves Windows console inheritance to windowsHide", () => {
		expect(shouldDetachKernel("win32")).toBe(false);
	});
});

/**
 * `shouldHideKernelWindow` decides whether the long-lived Python kernel
 * subprocess is spawned with `windowsHide: true`. On Windows, Bun maps that
 * option to `CREATE_NO_WINDOW`, which detaches the child from any inherited
 * console — breaking both (a) `LoadLibraryExW` for NumPy/pandas native
 * extensions and (b) SIGINT delivery via `GenerateConsoleCtrlEvent`. See
 * issue #1960. The tests below pin the two layered concerns:
 *
 * 1. `shouldHideKernelWindow` — pure predicate over the combined detection.
 * 2. `consoleAttached` — native HWND and stdio TTY evidence; either wins.
 */
describe("shouldHideKernelWindow", () => {
	it("inherits the host console on Windows when one is attached", () => {
		// Reporter's repro: omp launched in Windows Terminal, host has a
		// console, kernel must inherit so `import pandas` doesn't deadlock in
		// `_multiarray_umath` and SIGINT can recover the cell.
		expect(shouldHideKernelWindow({ platform: "win32", hostHasInheritableConsole: true })).toBe(false);
	});

	it("hides on Windows only when the host has no console at all (true service / daemon)", () => {
		// CREATE_NO_WINDOW here suppresses the console window Windows would
		// otherwise auto-allocate for the console-app Python kernel.
		expect(shouldHideKernelWindow({ platform: "win32", hostHasInheritableConsole: false })).toBe(true);
	});

	it("never sets windowsHide off-Windows (the option is a Win32-only flag)", () => {
		// On POSIX `windowsHide` is a no-op; the predicate must return false
		// everywhere off-Windows so the spawn site matches pre-fix behavior.
		expect(shouldHideKernelWindow({ platform: "linux", hostHasInheritableConsole: true })).toBe(false);
		expect(shouldHideKernelWindow({ platform: "linux", hostHasInheritableConsole: false })).toBe(false);
		expect(shouldHideKernelWindow({ platform: "darwin", hostHasInheritableConsole: true })).toBe(false);
		expect(shouldHideKernelWindow({ platform: "darwin", hostHasInheritableConsole: false })).toBe(false);
	});
});

describe("consoleAttached", () => {
	it("treats a ConPTY TTY as attached when GetConsoleWindow returns null", () => {
		expect(
			consoleAttached({
				nativeConsole: false,
				stdinIsTTY: true,
				stdoutIsTTY: true,
				stderrIsTTY: true,
			}),
		).toBe(true);
	});

	it("trusts the native console for fully redirected stdio", () => {
		expect(
			consoleAttached({
				nativeConsole: true,
				stdinIsTTY: false,
				stdoutIsTTY: false,
				stderrIsTTY: false,
			}),
		).toBe(true);
	});

	it("treats `omp -p '...' > out.txt` (stdout-only redirect) as console-attached", () => {
		expect(consoleAttached({ stdinIsTTY: true, stdoutIsTTY: false, stderrIsTTY: true })).toBe(true);
	});

	it("returns false without native-console or TTY evidence", () => {
		expect(
			consoleAttached({
				nativeConsole: false,
				stdinIsTTY: false,
				stdoutIsTTY: false,
				stderrIsTTY: false,
			}),
		).toBe(false);
	});
});

const interpreter = Bun.which("python3");
const SCORE = "/proc/self/oom_score_adj";

// Failure mode: the Python kernel, or a process its cells start, keeps Oh My Pi's OOM adjustment, so Linux, picking
// one process to kill for lack of memory, may kill Oh My Pi in its place; or the spawn changes Oh My Pi's value.
const KERNEL_SCORE = "starts the Python kernel and its child with OOM score 1000 without changing the host";
it.skipIf(!BELOW_TOOL_SCORE || !interpreter)(
	KERNEL_SCORE,
	async () => {
		await belowToolScore(import.meta.path, KERNEL_SCORE, async before => {
			using _settings = await useInMemorySettings();
			using temp = TempDir.createSync("@python-oom-score-");
			const kernel = await PythonKernel.start({ cwd: temp.path(), interpreter: interpreter ?? undefined });
			try {
				let output = "";
				const result = await kernel.execute(
					[
						"import os, subprocess",
						"assert os.getpid() == os.getsid(0)",
						`print(open("${SCORE}").read().strip())`,
						`print(subprocess.check_output(["/bin/cat", "${SCORE}"], text=True).strip())`,
					].join("\n"),
					{
						onChunk: chunk => {
							output += chunk;
						},
					},
				);
				expect(await Bun.file(SCORE).text()).toBe(before);
				expect(result.status).toBe("ok");
				expect(output).toBe("1000\n1000\n");
			} finally {
				await kernel.shutdown();
			}
		});
	},
	BELOW_TOOL_SCORE_TIMEOUT_MS,
);

// Failure mode: a Python kernel started where its launcher could not run (`spawnToolProcess` then spawns the
// interpreter itself) keeps Oh My Pi's nice value on one of its threads, or a process its cells start does, so they
// take CPU from Oh My Pi's own threads; or the start lowers the priority of one of this process's threads. Its
// `sitecustomize` starts a thread just after the kernel's first code has read its list of threads: one set from that
// list alone keeps Oh My Pi's value.
it.skipIf(!BELOW_TOOL_NICE || !interpreter)(
	"sets nice 19 on each thread of a Python kernel started without its launcher, and on its child",
	async () => {
		using _settings = await useInMemorySettings();
		const before = os.getPriority();
		using temp = TempDir.createSync("@python-nice-");
		const site = temp.join("site");
		await fs.promises.mkdir(site);
		await Bun.write(
			`${site}/sitecustomize.py`,
			[
				"import os, threading",
				"_listdir = os.listdir",
				"def _start_a_thread_once(path='.'):",
				"    tasks = _listdir(path)",
				"    if path == '/proc/self/task':",
				"        os.listdir = _listdir",
				"        threading.Thread(target=threading.Event().wait, daemon=True).start()",
				"    return tasks",
				"os.listdir = _start_a_thread_once",
				"",
			].join("\n"),
		);
		const spawn = spyOn(ptree, "spawnToolProcess").mockImplementation((async (cmd: string[], options?: object) =>
			Bun.spawn(cmd, options as never)) as unknown as typeof ptree.spawnToolProcess);
		let kernel: PythonKernel | undefined;
		try {
			kernel = await PythonKernel.start({
				cwd: temp.path(),
				interpreter: interpreter ?? undefined,
				env: { PYTHONPATH: site },
			});
			expect(spawn).toHaveBeenCalled();
			let output = "";
			const result = await kernel.execute(
				[
					"import json, os, subprocess",
					"def nice(stat):",
					'    return int(stat[stat.rindex(")") + 1:].split()[19 - 3])',
					"threads = []",
					'for task in os.listdir("/proc/self/task"):',
					"    try:",
					'        threads.append(nice(open(f"/proc/self/task/{task}/stat").read()))',
					"    except OSError:",
					"        pass",
					'child = nice(subprocess.check_output(["/bin/cat", "/proc/self/stat"], text=True))',
					'print(json.dumps({"threads": threads, "child": child}))',
				].join("\n"),
				{
					onChunk: chunk => {
						output += chunk;
					},
				},
			);
			expect(result.status).toBe("ok");
			const { threads, child } = JSON.parse(output) as { threads: number[]; child: number };
			expect(threads.length).toBeGreaterThan(0);
			expect({ threads: threads.filter(nice => nice !== 19), child }).toEqual({ threads: [], child: 19 });
			expect(threadNices().filter(nice => nice !== before)).toEqual([]);
		} finally {
			// The spy first: a kernel that failed to start, or a shutdown that fails, must not leave later tests on it.
			spawn.mockRestore();
			await kernel?.shutdown();
		}
	},
	RUN_TIMEOUT_MS,
);

/**
 * A `sitecustomize.py` in `dir`, which Python's startup (`site`) runs before any code of the program: it appends
 * the OOM adjustment its child reads to `record`.
 */
async function siteRecordingChildScore(dir: string, record: string): Promise<void> {
	await Bun.write(
		`${dir}/sitecustomize.py`,
		[
			"import subprocess",
			`with open(${JSON.stringify(record)}, "a") as record:`,
			`    subprocess.run(["/bin/cat", "${SCORE}"], stdout=record, check=True)`,
			"",
		].join("\n"),
	);
}

// Failure mode: the interpreter starts with the host's OOM adjustment and sets its own only in its first code:
// Python's startup runs `sitecustomize` before that, and a process it starts keeps the host's value.
const KERNEL_SITE_SCORE = "starts the Python kernel with OOM score 1000 before its sitecustomize runs";
it.skipIf(!BELOW_TOOL_SCORE || !interpreter)(
	KERNEL_SITE_SCORE,
	async () => {
		await belowToolScore(import.meta.path, KERNEL_SITE_SCORE, async before => {
			using _settings = await useInMemorySettings();
			using temp = TempDir.createSync("@python-site-score-");
			const site = temp.join("site");
			await fs.promises.mkdir(site);
			const record = temp.join("child-scores");
			await siteRecordingChildScore(site, record);
			const kernel = await PythonKernel.start({
				cwd: temp.path(),
				interpreter: interpreter ?? undefined,
				env: { PYTHONPATH: site },
			});
			await kernel.shutdown();
			expect(await Bun.file(SCORE).text()).toBe(before);
			expect(await Bun.file(record).text()).toBe("1000\n");
		});
	},
	BELOW_TOOL_SCORE_TIMEOUT_MS,
);

// Failure mode: the kernel gets the environment a shell imports instead of the one it was given: `dash` drops
// names that are not shell identifiers (an exported Bash function) and resets `IFS` and `OPTIND`.
it.skipIf(process.platform !== "linux" || !interpreter)(
	"starts the Python kernel with its environment unchanged",
	async () => {
		using _settings = await useInMemorySettings();
		using temp = TempDir.createSync("@python-env-");
		const vars: Record<string, string> = { "BASH_FUNC_f%%": "() { echo f; }", "a.b": "1", IFS: ":", OPTIND: "5" };
		const kernel = await PythonKernel.start({ cwd: temp.path(), interpreter: interpreter ?? undefined, env: vars });
		try {
			let output = "";
			// The environment the interpreter was started with: the kernel's init sets `os.environ` again.
			const result = await kernel.execute(
				[
					"import json",
					'started = dict(var.split("=", 1) for var in open("/proc/self/environ").read().split("\\0") if var)',
					`print(json.dumps({name: started.get(name) for name in ${JSON.stringify(Object.keys(vars))}}))`,
				].join("\n"),
				{
					onChunk: chunk => {
						output += chunk;
					},
				},
			);
			expect(result.status).toBe("ok");
			expect(JSON.parse(output)).toEqual(vars);
		} finally {
			await kernel.shutdown();
		}
	},
	20_000,
);

// Failure mode: as for the kernel, the probed interpreter's `sitecustomize` starts a process with the host's value.
const PROBE_SITE_SCORE = "runs the Python availability probe with OOM score 1000 before its sitecustomize runs";
it.skipIf(!BELOW_TOOL_SCORE || !interpreter)(
	PROBE_SITE_SCORE,
	async () => {
		await belowToolScore(import.meta.path, PROBE_SITE_SCORE, async before => {
			using temp = TempDir.createSync("@python-probe-site-score-");
			const record = temp.join("child-scores");
			await siteRecordingChildScore(temp.path(), record);
			const result = await runBoundedProbe([interpreter ?? "python3", "-c", "pass"], {
				cwd: temp.path(),
				env: { ...process.env, PYTHONPATH: temp.path() },
			});
			expect(result).toEqual({ exitCode: 0, timedOut: false, aborted: false });
			expect(await Bun.file(SCORE).text()).toBe(before);
			expect(await Bun.file(record).text()).toBe("1000\n");
		});
	},
	BELOW_TOOL_SCORE_TIMEOUT_MS,
);

/** `body` as an executable `python3` in `dir`, for a kernel or probe to start. */
async function fakePython(dir: TempDir, body: string): Promise<string> {
	const file = dir.join("python3");
	await fs.promises.writeFile(file, body, { mode: 0o755 });
	return file;
}

/** Interpreters that cannot start: a script whose `#!` interpreter is missing, a file the kernel cannot load. */
const CANNOT_EXEC = ["#!/nonexistent/interpreter\n", "exit 0\n"];

describe.skipIf(process.platform !== "linux")("Python interpreters that cannot start", () => {
	// Failure mode: an interpreter that cannot start is reported as a kernel that ran and exited 127, or runs as
	// shell code. The start fails with the errno of the interpreter's exec, the one its own spawn fails with.
	it(
		"fail the kernel's start with the error of their exec",
		async () => {
			using _settings = await useInMemorySettings();
			for (const body of CANNOT_EXEC) {
				using temp = TempDir.createSync("@python-no-exec-");
				const python = await fakePython(temp, body);
				const failure = await PythonKernel.start({ cwd: temp.path(), interpreter: python }).then(
					kernel => kernel.shutdown().then(() => "started"),
					(error: NodeJS.ErrnoException) => ({
						code: error.code,
						errno: error.errno === undefined ? undefined : Math.abs(error.errno),
						names: error.message.includes(python),
					}),
				);
				expect(failure).toEqual({ ...spawnFailure(python), names: true });
			}
		},
		RUN_TIMEOUT_MS,
	);

	// Failure mode: an interpreter that starts and exits 127 is taken for one that could not start.
	it(
		"leave a kernel that started and exited 127 reported by its exit",
		async () => {
			using _settings = await useInMemorySettings();
			using temp = TempDir.createSync("@python-exit-127-");
			const python = await fakePython(temp, "#!/bin/sh\nread -r request\nexit 127\n");
			await expect(PythonKernel.start({ cwd: temp.path(), interpreter: python })).rejects.toThrow(
				"exited with code 127",
			);
		},
		RUN_TIMEOUT_MS,
	);

	// Failure mode: the availability probe reports an interpreter that cannot start as one that exited 127, or
	// accepts one that runs as shell code and exits 0.
	it(
		"fail the availability probe with the error of their exec",
		async () => {
			using _settings = await useInMemorySettings();
			for (const body of CANNOT_EXEC) {
				using temp = TempDir.createSync("@python-probe-no-exec-");
				const python = await fakePython(temp, body);
				const availability = await checkPythonKernelAvailability(temp.path(), python, { forceProbe: true });
				const { code } = spawnFailure(python);
				expect(availability.reason).toStartWith(`No working Python interpreter found. Tried: ${python} (${code}`);
				expect(availability.reason).toContain(`'${python}')`);
			}
		},
		RUN_TIMEOUT_MS,
	);

	// Failure mode: a probed interpreter that starts and exits 127 is taken for one that could not start.
	it(
		"leave a probed interpreter that exited 127 reported by its exit",
		async () => {
			using _settings = await useInMemorySettings();
			using temp = TempDir.createSync("@python-probe-exit-127-");
			const python = await fakePython(temp, "#!/bin/sh\nexit 127\n");
			const availability = await checkPythonKernelAvailability(temp.path(), python, { forceProbe: true });
			expect(availability.reason).toBe(`No working Python interpreter found. Tried: ${python} (exit code 127)`);
		},
		RUN_TIMEOUT_MS,
	);
});

/** How long a stalled kernel start may stay unsettled before the case calls it held open. */
const STALL_BOUND_MS = 5_000;

describe.skipIf(process.platform !== "linux")("a Python kernel whose launcher stalls before its report", () => {
	// Failure mode: a launcher that stalls before the interpreter runs holds the kernel's start open past its
	// startup deadline and past the caller's abort, or the interpreter is started directly once it is ended. The
	// launcher is replaced here by a process that holds its report open and never reports.
	it(
		"ends the start at its deadline and at the caller's abort, and starts nothing in its place",
		async () => {
			using _settings = await useInMemorySettings();
			using temp = TempDir.createSync("@python-stalled-launch-");
			const python = await fakePython(temp, "#!/bin/sh\nexit 0\n");
			const launcher = `/proc/${process.pid}/exe`;
			const children: Subprocess[] = [];
			const spawned: string[] = [];
			const spawn = Bun.spawn.bind(Bun);
			const spy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options?: object) => {
				spawned.push(cmd[0]);
				const child = spawn(cmd[0] === launcher ? ["/bin/sleep", "30"] : cmd, options as never);
				children.push(child);
				return child;
			}) as unknown as typeof Bun.spawn);
			const timers: NodeJS.Timeout[] = [];
			const starts = [
				() => ({ deadlineMs: Date.now() + 300 }),
				() => {
					const caller = new AbortController();
					timers.push(setTimeout(() => caller.abort(new Error("cancelled by the caller")), 300));
					return { signal: caller.signal };
				},
			];
			const outcomes: string[] = [];
			try {
				for (const start of starts) {
					const began = Date.now();
					// A wall-clock bound on purpose: it bounds a start that a stalled process holds open.
					const outcome = await Promise.race([
						PythonKernel.start({ cwd: temp.path(), interpreter: python, ...start() }).then(
							kernel => kernel.shutdown().then(() => "started"),
							(error: Error) => error.message,
						),
						Bun.sleep(STALL_BOUND_MS).then(() => "still starting"),
					]);
					outcomes.push(`${outcome}${Date.now() - began < STALL_BOUND_MS ? "" : " (late)"}`);
				}
			} finally {
				for (const timer of timers) clearTimeout(timer);
				spy.mockRestore();
				for (const child of children) child.kill("SIGKILL");
				await Promise.race([Promise.all(children.map(child => child.exited)), Bun.sleep(5_000)]);
			}
			expect(outcomes).toEqual(["Python kernel launch timed out", "cancelled by the caller"]);
			expect(spawned).toEqual([launcher, launcher]);
		},
		2 * STALL_BOUND_MS + 10_000,
	);
});

// Failure mode: the JS kernel subprocess, or a process its cells start, keeps Oh My Pi's OOM adjustment, so Linux,
// picking one process to kill for lack of memory, may kill Oh My Pi in its place; or the spawn changes Oh My Pi's
// value.
const JS_KERNEL_SCORE =
	"starts the JS kernel subprocess and the processes its cells start with OOM score 1000 without changing the host";
it.skipIf(!BELOW_TOOL_SCORE)(
	JS_KERNEL_SCORE,
	async () => {
		await belowToolScore(import.meta.path, JS_KERNEL_SCORE, async before => {
			using temp = TempDir.createSync("@js-oom-score-");
			const sessionKey = `js-oom-score:${crypto.randomUUID()}`;
			let output = "";
			try {
				await executeInVmContext({
					sessionKey,
					sessionId: sessionKey,
					cwd: temp.path(),
					session: {
						cwd: temp.path(),
						hasUI: false,
						getSessionFile: () => null,
						getSessionSpawns: () => null,
						settings: Settings.isolated(),
					},
					code: [
						// The cell's own module loader in the kernel subprocess, not imports of this test.
						'const fs = await import("node:fs");',
						'const { execFileSync } = await import("node:child_process");',
						`const score = ${JSON.stringify(SCORE)};`,
						'const spawned = Bun.spawn(["/bin/cat", score], { stdout: "pipe" });',
						"console.log(JSON.stringify({",
						"\tpid: process.pid,",
						'\tkernel: fs.readFileSync(score, "utf8").trim(),',
						"\tspawn: (await spawned.stdout.text()).trim(),",
						"\tshell: (await Bun.$`/bin/cat /proc/self/oom_score_adj`.text()).trim(),",
						'\tchildProcess: execFileSync("/bin/cat", [score], { encoding: "utf8" }).trim(),',
						"}));",
					].join("\n"),
					filename: "oom-score.js",
					timeoutMs: 30_000,
					runState: {
						onText: chunk => {
							output += chunk;
						},
					},
				});
			} finally {
				await disposeAllVmContexts();
			}
			expect(await Bun.file(SCORE).text()).toBe(before);
			const { pid, ...scores } = JSON.parse(output);
			// Another pid: the cell ran in the kernel subprocess, not in a Worker of this process.
			expect(pid).not.toBe(process.pid);
			expect(scores).toEqual({ kernel: "1000", spawn: "1000", shell: "1000", childProcess: "1000" });
		});
	},
	BELOW_TOOL_SCORE_TIMEOUT_MS,
);

// Failure mode: the JS kernel subprocess, which runs its cells on its own threads, keeps Oh My Pi's nice value on one
// of them, or a process its cells start does, so they take CPU from Oh My Pi's own threads; or the start lowers the
// priority of one of this process's threads.
it.skipIf(!BELOW_TOOL_NICE)(
	"sets nice 19 on each thread of the JS kernel subprocess and on the processes its cells start",
	async () => {
		const before = os.getPriority();
		using temp = TempDir.createSync("@js-nice-");
		const sessionKey = `js-nice:${crypto.randomUUID()}`;
		let output = "";
		try {
			await executeInVmContext({
				sessionKey,
				sessionId: sessionKey,
				cwd: temp.path(),
				session: {
					cwd: temp.path(),
					hasUI: false,
					getSessionFile: () => null,
					getSessionSpawns: () => null,
					settings: Settings.isolated(),
				},
				code: [
					// The cell's own module loader in the kernel subprocess, not imports of this test.
					'const fs = await import("node:fs");',
					'const { execFileSync } = await import("node:child_process");',
					"// Field 19 of a stat, counted after the name.",
					'const nice = stat => Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ")[16]);',
					"const threads = [];",
					'for (const task of fs.readdirSync("/proc/self/task")) {',
					"\ttry {",
					'\t\tthreads.push(nice(fs.readFileSync("/proc/self/task/" + task + "/stat", "utf8")));',
					"\t} catch {}",
					"}",
					"console.log(JSON.stringify({",
					"\tpid: process.pid,",
					"\tthreads,",
					'\tchild: nice(execFileSync("/bin/cat", ["/proc/self/stat"], { encoding: "utf8" })),',
					"}));",
				].join("\n"),
				filename: "nice.js",
				timeoutMs: 30_000,
				runState: {
					onText: chunk => {
						output += chunk;
					},
				},
			});
		} finally {
			await disposeAllVmContexts();
		}
		const { pid, threads, child } = JSON.parse(output) as { pid: number; threads: number[]; child: number };
		// Another pid: the cell ran in the kernel subprocess, not in a Worker of this process.
		expect(pid).not.toBe(process.pid);
		expect(threads.length).toBeGreaterThan(1);
		expect({ threads: threads.filter(nice => nice !== 19), child }).toEqual({ threads: [], child: 19 });
		expect(threadNices().filter(nice => nice !== before)).toEqual([]);
	},
	RUN_TIMEOUT_MS,
);

// Failure mode: a program that imports `runCli` and passes it the JS eval selector in its own process (an SDK
// embedding, a test) lowers the priority of its own threads, or raises its own OOM adjustment, as the JS kernel
// subprocess does.
const SELECTOR_EMBED = "keeps the values of a program that passes the JS eval selector to runCli in its own process";
it.skipIf(!BELOW_TOOL_NICE || !BELOW_TOOL_SCORE)(
	SELECTOR_EMBED,
	async () => {
		await belowToolScore(import.meta.path, SELECTOR_EMBED, async score => {
			const before = os.getPriority();
			using temp = TempDir.createSync("@js-selector-embed-");
			const script = temp.join("embed.ts");
			await Bun.write(
				script,
				[
					`const { runCli } = await import(${JSON.stringify(path.join(import.meta.dir, "..", "..", "src", "cli.ts"))});`,
					"// The selector's handler listens for the parent's messages once its synchronous start has run.",
					"const listening = Promise.withResolvers();",
					"const on = process.on.bind(process);",
					"process.on = (event, listener) => {",
					'\tif (event === "message") listening.resolve();',
					"\treturn on(event, listener);",
					"};",
					'void runCli(["__omp_worker_js_eval_process"]);',
					"await listening.promise;",
					'console.log("dispatched");',
				].join("\n"),
			);
			// An IPC channel, as the parent of a JS kernel gives it: without one the selector's handler ends the process.
			const child = Bun.spawn([process.execPath, script], {
				cwd: temp.path(),
				ipc() {},
				stdout: "pipe",
				stderr: "pipe",
			});
			try {
				const reader = child.stdout.getReader();
				const decoder = new TextDecoder();
				let printed = "";
				while (!printed.includes("dispatched\n")) {
					const { value, done } = await reader.read();
					if (done) break;
					printed += decoder.decode(value, { stream: true });
				}
				expect(printed).toContain("dispatched\n");
				const threads = threadNices(child.pid).filter(nice => nice !== before);
				const childScore = fs.readFileSync(`/proc/${child.pid}/oom_score_adj`, "utf8");
				expect({ threads, score: childScore }).toEqual({ threads: [], score });
			} finally {
				child.kill("SIGKILL");
				await child.exited;
			}
		});
	},
	BELOW_TOOL_SCORE_TIMEOUT_MS,
);
