/**
 * The test preload's own daemon dir (test/preload-daemon.ts). A `bun test` run gets a temp dir as `OMP_DAEMON_DIR`
 * instead of the per-user one under its home, and once its tests have run, the daemon started there is gone with the
 * dir, also one that answers nothing. A process the preload did not see launched is left alone.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DAEMON_WORKER_ARG } from "../src/daemon/protocol";

const preload = path.join(import.meta.dir, "preload.ts");
const srcDir = path.join(import.meta.dir, "..", "src");
// The child's project is a temp dir, where no package resolves: it imports each module by the path resolved here.
const utilsEntry = Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir);

interface ChildReport {
	/** The daemon the child's test started, when it started one. */
	pid?: number;
	/** The daemon dir the child's test saw. */
	dir: string;
	/** The per-user dir the child would use without the preload's. */
	defaultDir: string;
	/** A process that inherits the dir and names the daemon's selector, which the child left running. */
	bystander?: number;
}

function daemonOf(report: ChildReport, output: string): number {
	if (report.pid === undefined) throw new Error(`no daemon in the report:\n${output}`);
	return report.pid;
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
 * Runs one test file in a project that loads the test preload, with a home of its own. The file starts the daemon
 * through the client unless `startDaemon` is false, then does `after`, and prints what it saw.
 */
async function runChild(
	home: TempDir,
	project: TempDir,
	after: string,
	startDaemon = true,
): Promise<{ report: ChildReport; output: string }> {
	fs.writeFileSync(project.join("bunfig.toml"), `[test]\npreload = ${JSON.stringify([preload])}\n`);
	fs.writeFileSync(
		project.join("daemon.test.ts"),
		[
			'import { test } from "bun:test";',
			`import { getDaemonDir } from ${JSON.stringify(utilsEntry)};`,
			`import { closeDaemonClient, daemonClient } from ${JSON.stringify(path.join(srcDir, "daemon", "client.ts"))};`,
			`import { daemonDir } from ${JSON.stringify(path.join(srcDir, "daemon", "paths.ts"))};`,
			'test("runs", async () => {',
			startDaemon ? "\tconst pid = (await daemonClient()).welcome.daemon.pid;" : "\tconst pid = undefined;",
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
	expect(child.exitCode, output).toBe(0);
	return { report: JSON.parse(line[1]) as ChildReport, output };
}

describe.skipIf(process.platform === "win32")("test preload daemon dir", () => {
	it("gives a run a temp daemon dir, and stops its daemon and removes the dir once the run's tests end", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");

		const { report, output } = await runChild(home, project, "");

		expect(report.dir, output).not.toBe(report.defaultDir);
		expect(report.dir.startsWith(home.path()), output).toBe(false);
		expect(exited(daemonOf(report, output)), output).toBe(true);
		expect(fs.existsSync(report.dir), output).toBe(false);
		expect(fs.existsSync(report.defaultDir), output).toBe(false);
	}, 60_000);

	it("removes the run's unused dir when a test ends the process before the hooks run", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");

		// The report is written synchronously, so it is out before the exit.
		const { report, output } = await runChild(
			home,
			project,
			'\t(await import("node:fs")).writeSync(1, "CHILD_REPORT " + JSON.stringify(report) + "\\n");\n\tprocess.exit(0);',
			false,
		);

		expect(report.dir, output).not.toBe(report.defaultDir);
		expect(fs.existsSync(report.dir), output).toBe(false);
	}, 60_000);

	it("kills the run's daemon when it answers nothing", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");

		// Stopped, it keeps its lock and its socket, and answers neither the probe nor the shutdown.
		const { report, output } = await runChild(
			home,
			project,
			'\tawait closeDaemonClient();\n\tprocess.kill(pid, "SIGSTOP");',
		);

		const pid = daemonOf(report, output);
		try {
			expect(exited(pid), output).toBe(true);
			expect(fs.existsSync(report.dir), output).toBe(false);
		} finally {
			if (!exited(pid)) process.kill(pid, "SIGKILL");
		}
	}, 60_000);

	it("leaves a process running that inherits the dir and names the daemon's selector", async () => {
		using home = TempDir.createSync("omp-preload-home-");
		using project = TempDir.createSync("omp-preload-daemon-");

		// As a `grep` for the daemon in a shell a test started. The `:` keeps `sh` from replacing itself with `sleep`,
		// and its own group lets the cleanup stop `sleep` with it. It holds none of the child's pipes, which this test
		// reads to their end.
		const { report, output } = await runChild(
			home,
			project,
			[
				`\tconst bystander = Bun.spawn(["sh", "-c", "sleep 60; :", ${JSON.stringify(DAEMON_WORKER_ARG)}], { env: { ...process.env }, detached: true, stdio: ["ignore", "ignore", "ignore"] });`,
				"\tbystander.unref();",
				"\treport.bystander = bystander.pid;",
			].join("\n"),
		);

		const bystander = report.bystander;
		if (bystander === undefined) throw new Error(`no bystander in the report:\n${output}`);
		try {
			expect(exited(daemonOf(report, output)), output).toBe(true);
			expect(exited(bystander), output).toBe(false);
		} finally {
			try {
				process.kill(-bystander, "SIGKILL");
			} catch {
				// The group is gone.
			}
		}
	}, 60_000);
});
