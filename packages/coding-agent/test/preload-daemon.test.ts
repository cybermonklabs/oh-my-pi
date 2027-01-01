/**
 * The test preload's own daemon dir (test/preload-daemon.ts). A `bun test` run gets a temp dir as `OMP_DAEMON_DIR`
 * instead of the per-user one under its home, and once its tests have run, the daemon started there is gone with the
 * dir: also one that answers nothing, one whose launch claim was gone before the run looked, one whose log line shows
 * only after the teardown began or as it finds the lock free, and one whose first pin fails. A process the preload
 * did not see launched is left alone, also one logged with its start mark that runs no daemon and one that runs the
 * daemon's selector with another start mark, and the teardown ends within its time when a wait in it never settles.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DAEMON_WORKER_ARG } from "../src/daemon/protocol";

const preload = path.join(import.meta.dir, "preload.ts");
const srcDir = path.join(import.meta.dir, "..", "src");
// The child's project is a temp dir, where no package resolves: it imports each module by the path resolved here.
const utilsEntry = Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir);
// The module the preload loads too, so a test in the child changes the preload's `Process` with its own.
const nativesEntry = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);
const clientModule = path.join(srcDir, "daemon", "client.ts");
const pathsModule = path.join(srcDir, "daemon", "paths.ts");
/** The preload's teardown hook timeout (`TEARDOWN_HOOK_MS` in test/preload-daemon.ts). */
const TEARDOWN_HOOK_MS = 10_000;
/** Where a child names each process it leaves to {@link cleanUp}, one `{ pid, startMark }` line each. */
const LEFTOVERS = "leftovers.jsonl";

interface ChildReport {
	/** The daemon the child's test started, when it started one. */
	pid?: number;
	/** The daemon dir the child's test saw. */
	dir: string;
	/** The per-user dir the child would use without the preload's. */
	defaultDir: string;
	/** Processes that the child left running and that the preload must leave alone. */
	bystanders?: number[];
}

interface ChildRun {
	report: ChildReport;
	output: string;
	exitCode: number | null;
	/** The teardown's own count of its time, from the error it throws when it fails: `after <n> ms`. */
	teardownMs?: number;
}

function daemonOf(report: ChildReport, output: string): number {
	if (report.pid === undefined) throw new Error(`no daemon in the report:\n${output}`);
	return report.pid;
}

function bystandersOf(report: ChildReport, output: string): number[] {
	if (!report.bystanders?.length) throw new Error(`no bystander in the report:\n${output}`);
	return report.bystanders;
}

/** Whether `pid` has exited: it is gone, or on Linux a zombie its parent has not reaped yet. */
function exited(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return !(error instanceof Error && "code" in error && error.code === "EPERM");
	}
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat[stat.lastIndexOf(")") + 2] === "Z";
	} catch {
		return false;
	}
}

/**
 * Kills, with its descendants, each process a child named in {@link LEFTOVERS} that still runs with the start mark it
 * had then: a daemon the preload missed, or a bystander. Runs whether or not the child passed or reported.
 */
function cleanUp(project: TempDir): void {
	let text: string;
	try {
		text = fs.readFileSync(project.join(LEFTOVERS), "utf8");
	} catch {
		return;
	}
	for (const line of text.split("\n")) {
		if (!line) continue;
		const { pid, startMark } = JSON.parse(line) as { pid: number; startMark?: string };
		const left = Process.fromPid(pid);
		if (left && startMark && left.startMark === startMark && left.status() === "running") left.killTree();
	}
}

/**
 * The lines of a child's module that name a process it leaves to {@link cleanUp}: `leave(pid)`, before the process
 * can be missed.
 */
function leaveFunction(project: TempDir): string {
	return [
		"function leave(pid: number): void {",
		"\tconst startMark = natives.Process.fromPid(pid)?.startMark;",
		`\tfs.appendFileSync(${JSON.stringify(project.join(LEFTOVERS))}, JSON.stringify({ pid, startMark }) + "\\n");`,
		"}",
	].join("\n");
}

/**
 * Runs one test file in a project that loads the test preload, with a home of its own. The file starts the daemon
 * through the client unless `startDaemon` is false, then does `after`, and prints what it saw. `files` are written
 * beside it. The caller checks the exit code, and calls {@link cleanUp} whatever happened.
 */
async function runChild(
	home: TempDir,
	project: TempDir,
	after: string,
	options: { startDaemon?: boolean; files?: Record<string, string> } = {},
): Promise<ChildRun> {
	const { startDaemon = true, files = {} } = options;
	fs.writeFileSync(project.join("bunfig.toml"), `[test]\npreload = ${JSON.stringify([preload])}\n`);
	for (const [name, text] of Object.entries(files)) fs.writeFileSync(project.join(name), text);
	fs.writeFileSync(
		project.join("daemon.test.ts"),
		[
			'import { mock, test } from "bun:test";',
			'import * as fs from "node:fs";',
			`import * as natives from ${JSON.stringify(nativesEntry)};`,
			`import { getDaemonDir } from ${JSON.stringify(utilsEntry)};`,
			`import { closeDaemonClient, daemonClient } from ${JSON.stringify(clientModule)};`,
			`import { daemonDir, daemonLaunchLogPath } from ${JSON.stringify(pathsModule)};`,
			leaveFunction(project),
			'test("runs", async () => {',
			startDaemon ? "\tconst pid = (await daemonClient()).welcome.daemon.pid;" : "\tconst pid = undefined;",
			"\tif (pid !== undefined) leave(pid);",
			"\tconst report: Record<string, unknown> = { pid, dir: daemonDir(), defaultDir: getDaemonDir() };",
			after,
			'\tconsole.log("CHILD_REPORT " + JSON.stringify(report));',
			"});",
			"",
		].join("\n"),
	);
	const env: Record<string, string | undefined> = { ...process.env, HOME: home.path() };
	// The per-user dir follows these before HOME: drop them, so that dir is under the home this run made.
	for (const name of Object.keys(env)) if (name.startsWith("XDG_")) delete env[name];
	const child = Bun.spawn([process.execPath, "test", "./daemon.test.ts"], {
		cwd: project.path(),
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	await child.exited;
	const output = `${stdout}\n${stderr}`;
	const line = output.match(/^CHILD_REPORT (.*)$/m);
	if (!line) throw new Error(`the child printed no report:\n${output}`);
	const took = output.match(/was not cleaned up after (\d+) ms/);
	return {
		report: JSON.parse(line[1]) as ChildReport,
		output,
		exitCode: child.exitCode,
		teardownMs: took ? Number(took[1]) : undefined,
	};
}

/**
 * Launches the daemon from another process, as a CLI a test starts, then stops it and removes its launch claim, as
 * the daemon does once started: it answers nothing, and no claim names it. Prints its pid.
 */
function launcherScript(project: TempDir): string {
	return [
		'import * as fs from "node:fs";',
		`import * as natives from ${JSON.stringify(nativesEntry)};`,
		`import { closeDaemonClient, daemonClient } from ${JSON.stringify(clientModule)};`,
		`import { daemonLaunchClaimPath } from ${JSON.stringify(pathsModule)};`,
		leaveFunction(project),
		"const pid = (await daemonClient()).welcome.daemon.pid;",
		"await closeDaemonClient();",
		"leave(pid);",
		'process.kill(pid, "SIGSTOP");',
		"fs.rmSync(daemonLaunchClaimPath(), { force: true });",
		"fs.writeSync(1, JSON.stringify({ pid }));",
		"process.exit(0);",
		"",
	].join("\n");
}

describe.skipIf(process.platform === "win32")("test preload daemon dir", () => {
	it("gives a run a temp daemon dir, and stops its daemon and removes the dir once the run's tests end", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");
		try {
			const { report, output, exitCode } = await runChild(home, project, "");

			expect(exitCode, output).toBe(0);
			expect(report.dir, output).not.toBe(report.defaultDir);
			expect(report.dir.startsWith(home.path()), output).toBe(false);
			expect(exited(daemonOf(report, output)), output).toBe(true);
			expect(fs.existsSync(report.dir), output).toBe(false);
			expect(fs.existsSync(report.defaultDir), output).toBe(false);
		} finally {
			cleanUp(project);
		}
	}, 60_000);

	it("removes the run's unused dir when a test ends the process before the hooks run", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");

		// The report is written synchronously, so it is out before the exit.
		const { report, output, exitCode } = await runChild(
			home,
			project,
			'\tfs.writeSync(1, "CHILD_REPORT " + JSON.stringify(report) + "\\n");\n\tprocess.exit(0);',
			{ startDaemon: false },
		);

		expect(exitCode, output).toBe(0);
		expect(report.dir, output).not.toBe(report.defaultDir);
		expect(fs.existsSync(report.dir), output).toBe(false);
	}, 60_000);

	it("kills the run's daemon when it answers nothing", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");
		try {
			// Stopped, it keeps its lock and its socket, and answers neither the probe nor the shutdown.
			const { report, output, exitCode } = await runChild(
				home,
				project,
				'\tawait closeDaemonClient();\n\tprocess.kill(pid, "SIGSTOP");',
			);

			expect(exitCode, output).toBe(0);
			expect(exited(daemonOf(report, output)), output).toBe(true);
			expect(fs.existsSync(report.dir), output).toBe(false);
		} finally {
			cleanUp(project);
		}
	}, 60_000);

	it("kills a daemon another process launched whose launch claim was gone before the run looked", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");
		try {
			// The test's process waits in `spawnSync` while the launcher starts the daemon, stops it and removes its
			// claim: by the time this process runs again, only the launch log names the daemon.
			const { report, output, exitCode } = await runChild(
				home,
				project,
				[
					'\tconst launcher = Bun.spawnSync([process.execPath, "./launcher.ts"], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });',
					"\tconst launched = launcher.stdout.toString();",
					'\tif (launcher.exitCode !== 0) throw new Error("the launcher failed: " + launched + launcher.stderr.toString());',
					"\treport.pid = JSON.parse(launched).pid;",
				].join("\n"),
				{ startDaemon: false, files: { "launcher.ts": launcherScript(project) } },
			);

			expect(exitCode, output).toBe(0);
			expect(exited(daemonOf(report, output)), output).toBe(true);
			expect(fs.existsSync(report.dir), output).toBe(false);
		} finally {
			cleanUp(project);
		}
	}, 60_000);

	it("kills a daemon whose log line shows only after the teardown began", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");
		try {
			// As a line another process of the run appends late: the teardown's first reads find none, and the line
			// shows 2 s after the test, while the stopped daemon holds the dir's lock.
			const { report, output, exitCode } = await runChild(
				home,
				project,
				[
					"\tawait closeDaemonClient();",
					'\tprocess.kill(pid, "SIGSTOP");',
					'\tconst line = fs.readFileSync(daemonLaunchLogPath(), "utf8");',
					'\tif (!line.trim()) throw new Error("the launch left no line in the log");',
					'\tfs.writeFileSync("late-line", line);',
					'\tfs.writeFileSync(daemonLaunchLogPath(), "");',
					'\tconst appender = Bun.spawn(["sh", "-c", \'sleep 2; cat late-line >> "$0"\', daemonLaunchLogPath()], { detached: true, stdio: ["ignore", "ignore", "ignore"] });',
					"\tappender.unref();",
					"\tleave(appender.pid);",
				].join("\n"),
			);

			expect(exitCode, output).toBe(0);
			expect(exited(daemonOf(report, output)), output).toBe(true);
			expect(fs.existsSync(report.dir), output).toBe(false);
		} finally {
			cleanUp(project);
		}
	}, 60_000);

	it("kills the run's daemon when it could not be checked at first, by checking again", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");
		try {
			// The first read of the stopped daemon's arguments comes back empty, as when they cannot be read; the
			// next ones work.
			const { report, output, exitCode } = await runChild(
				home,
				project,
				[
					"\tawait closeDaemonClient();",
					'\tprocess.kill(pid, "SIGSTOP");',
					"\tconst args = natives.Process.prototype.args;",
					"\tlet failed = false;",
					"\tnatives.Process.prototype.args = function (this: natives.Process): string[] {",
					"\t\tif (this.pid !== pid || failed) return args.call(this);",
					"\t\tfailed = true;",
					"\t\treturn [];",
					"\t};",
				].join("\n"),
			);

			expect(exitCode, output).toBe(0);
			expect(exited(daemonOf(report, output)), output).toBe(true);
			expect(fs.existsSync(report.dir), output).toBe(false);
		} finally {
			cleanUp(project);
		}
	}, 60_000);

	it("kills a daemon whose log line is appended as the teardown finds the lock free", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");
		try {
			// `late` stands for a daemon another process of the run launched just then: it runs the daemon's selector,
			// and its line is appended during the first lock probe that finds the lock free. The native class's statics
			// cannot be replaced, so the module the preload loads is, with a lock class whose probe does that. The file
			// beside the log marks the dir used.
			const { report, output, exitCode } = await runChild(
				home,
				project,
				[
					`\tconst late = Bun.spawn(["sh", "-c", "sleep 60; :", ${JSON.stringify(DAEMON_WORKER_ARG)}], { detached: true, stdio: ["ignore", "ignore", "ignore"] });`,
					"\tlate.unref();",
					"\tleave(late.pid);",
					"\treport.pid = late.pid;",
					'\tfs.writeFileSync(daemonDir() + "/used", "");',
					"\tconst line = JSON.stringify({ pid: late.pid, startMark: natives.Process.fromPid(late.pid)?.startMark }) + '\\n';",
					"\tconst RealLock = natives.FileLock;",
					"\tlet appended = false;",
					"\tclass Lock extends RealLock {",
					"\t\tstatic isHeld(lock: string): boolean {",
					"\t\t\tconst held = RealLock.isHeld(lock);",
					"\t\t\tif (!held && !appended) {",
					"\t\t\t\tappended = true;",
					"\t\t\t\tfs.appendFileSync(daemonLaunchLogPath(), line);",
					"\t\t\t}",
					"\t\t\treturn held;",
					"\t\t}",
					"\t}",
					`\tmock.module(${JSON.stringify(nativesEntry)}, () => ({ ...natives, FileLock: Lock }));`,
				].join("\n"),
				{ startDaemon: false },
			);

			expect(exitCode, output).toBe(0);
			expect(exited(daemonOf(report, output)), output).toBe(true);
			expect(fs.existsSync(report.dir), output).toBe(false);
		} finally {
			cleanUp(project);
		}
	}, 60_000);

	it("leaves a logged process running that runs no daemon, or runs the selector with another start mark", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");
		try {
			// `plain` is logged with its own start mark but runs no daemon. `named` runs the daemon's selector and is
			// logged with an earlier start mark, as a process that took a launched daemon's pid after the daemon exited.
			const { report, output, exitCode } = await runChild(
				home,
				project,
				[
					'\tconst options = { detached: true, stdio: ["ignore", "ignore", "ignore"] } as const;',
					'\tconst plain = Bun.spawn(["sleep", "60"], options);',
					`\tconst named = Bun.spawn(["sh", "-c", "sleep 60; :", ${JSON.stringify(DAEMON_WORKER_ARG)}], options);`,
					"\tconst mark = (p: number): string => {",
					"\t\tconst m = natives.Process.fromPid(p)?.startMark;",
					'\t\tif (!m) throw new Error("no start mark for pid " + p);',
					"\t\treturn m;",
					"\t};",
					"\tfor (const p of [plain, named]) {",
					"\t\tp.unref();",
					"\t\tleave(p.pid);",
					"\t}",
					"\tconst earlier = mark(named.pid).replace(/\\d+$/, digits => String(Number(digits) - 1));",
					"\tfs.appendFileSync(",
					"\t\tdaemonLaunchLogPath(),",
					'\t\t[{ pid: plain.pid, startMark: mark(plain.pid) }, { pid: named.pid, startMark: earlier }].map(l => JSON.stringify(l) + "\\n").join(""),',
					"\t);",
					"\treport.bystanders = [plain.pid, named.pid];",
				].join("\n"),
				{ startDaemon: false },
			);

			expect(exitCode, output).toBe(0);
			for (const bystander of bystandersOf(report, output)) expect(exited(bystander), output).toBe(false);
			expect(fs.existsSync(report.dir), output).toBe(false);
		} finally {
			cleanUp(project);
		}
	}, 60_000);

	it("ends the teardown within its time when a native wait never settles, and names that wait", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");
		try {
			// Stopped, the daemon takes no shutdown and is killed at once; no wait for its exit settles, as when the
			// addon's pool is busy. The teardown reports the wait and fails the run, before the hook's timeout.
			const { report, output, exitCode, teardownMs } = await runChild(
				home,
				project,
				[
					"\tawait closeDaemonClient();",
					'\tprocess.kill(pid, "SIGSTOP");',
					"\tnatives.Process.prototype.waitForExit = () => new Promise(() => {});",
				].join("\n"),
			);

			const pid = daemonOf(report, output);
			expect(exitCode, output).not.toBe(0);
			expect(output).toContain(`pid ${pid} was not seen to exit`);
			expect(teardownMs, output).toBeLessThan(TEARDOWN_HOOK_MS);
			expect(exited(pid), output).toBe(true);
			expect(fs.existsSync(report.dir), output).toBe(false);
		} finally {
			cleanUp(project);
		}
	}, 60_000);

	it("leaves a process running that inherits the dir and names the daemon's selector", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");
		try {
			// As a `grep` for the daemon in a shell a test started. The `:` keeps `sh` from replacing itself with
			// `sleep`. It holds none of the child's pipes, which this test reads to their end.
			const { report, output, exitCode } = await runChild(
				home,
				project,
				[
					`\tconst bystander = Bun.spawn(["sh", "-c", "sleep 60; :", ${JSON.stringify(DAEMON_WORKER_ARG)}], { env: { ...process.env }, detached: true, stdio: ["ignore", "ignore", "ignore"] });`,
					"\tbystander.unref();",
					"\tleave(bystander.pid);",
					"\treport.bystanders = [bystander.pid];",
				].join("\n"),
			);

			expect(exitCode, output).toBe(0);
			expect(exited(daemonOf(report, output)), output).toBe(true);
			for (const bystander of bystandersOf(report, output)) expect(exited(bystander), output).toBe(false);
		} finally {
			cleanUp(project);
		}
	}, 60_000);
});
