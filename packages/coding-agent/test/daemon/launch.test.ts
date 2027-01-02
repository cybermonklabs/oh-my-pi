import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { processStartTime } from "../../src/daemon/children";
import { claimDaemonLaunch, liveHandover, noteLaunchedDaemon } from "../../src/daemon/launch";
import { daemonHandoverPath, daemonLaunchClaimPath, daemonLaunchLogPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV } from "../../src/daemon/protocol";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

let harness: IsolatedDaemon;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	await harness.dispose();
});

/** `pid` held, as a launcher holds the daemon it spawned. */
function pin(pid: number): Process {
	const pinned = Process.fromPid(pid);
	if (!pinned) throw new Error(`pid ${pid} could not be pinned`);
	return pinned;
}

describe("claimDaemonLaunch", () => {
	it("admits one of many concurrent launchers", async () => {
		const results = await Promise.all(Array.from({ length: 8 }, () => claimDaemonLaunch(60_000)));
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await claimDaemonLaunch(60_000)).toBe(false);
	});

	it("lets the next launcher take over a stale claim", async () => {
		expect(await claimDaemonLaunch(1_000)).toBe(true);
		const past = new Date(Date.now() - 5_000);
		await fs.utimes(daemonLaunchClaimPath(), past, past);
		expect(await claimDaemonLaunch(1_000)).toBe(true);
		expect(await claimDaemonLaunch(1_000)).toBe(false);
	});

	it("admits one of many launchers taking over the same stale claim, and keeps that claim in force", async () => {
		expect(await claimDaemonLaunch(60_000)).toBe(true);
		const past = new Date(Date.now() - 120_000);
		await fs.utimes(daemonLaunchClaimPath(), past, past);
		const results = await Promise.all(Array.from({ length: 8 }, () => claimDaemonLaunch(60_000)));
		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await claimDaemonLaunch(60_000)).toBe(false);
	});

	it("holds a stale claim for every launcher until the daemon it names exits", async () => {
		const daemon = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
		harness.track(daemon.pid);
		expect(await claimDaemonLaunch(1_000)).toBe(true);
		await noteLaunchedDaemon(pin(daemon.pid));
		const past = new Date(Date.now() - 3_600_000);
		await fs.utimes(daemonLaunchClaimPath(), past, past);
		const whileStarting = await Promise.all(Array.from({ length: 8 }, () => claimDaemonLaunch(1_000)));
		expect(whileStarting).not.toContain(true);

		daemon.stdin.end();
		await daemon.exited;
		const afterExit = await Promise.all(Array.from({ length: 8 }, () => claimDaemonLaunch(1_000)));
		expect(afterExit.filter(Boolean)).toHaveLength(1);
	});
});

describe("noteLaunchedDaemon", () => {
	it("appends each launched daemon to the dir's launch log, and keeps no log where the dir has none", async () => {
		const daemon = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
		harness.track(daemon.pid);
		try {
			await noteLaunchedDaemon(pin(daemon.pid));
			expect(await Bun.file(daemonLaunchLogPath()).exists()).toBe(false);
			expect(await Bun.file(daemonLaunchClaimPath()).json()).toEqual({
				pid: daemon.pid,
				startedAt: processStartTime(daemon.pid),
			});

			await fs.writeFile(daemonLaunchLogPath(), "", { mode: 0o600 });
			await noteLaunchedDaemon(pin(daemon.pid));
			await noteLaunchedDaemon(pin(daemon.pid));
			const launch = { pid: daemon.pid, startMark: Process.fromPid(daemon.pid)?.startMark };
			expect(launch.startMark).toEqual(expect.any(String));
			const lines = (await fs.readFile(daemonLaunchLogPath(), "utf8")).split("\n");
			expect(lines.pop()).toBe("");
			expect(lines.map(line => JSON.parse(line))).toEqual([launch, launch]);
		} finally {
			daemon.stdin.end();
			await daemon.exited;
		}
	});

	it("writes the log line and the claim in the dir the daemon was launched in, though the env moves on first", async () => {
		const daemon = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
		harness.track(daemon.pid);
		using other = TempDir.createSync("omp-launch-other-");
		const launchDir = process.env[DAEMON_DIR_ENV];
		const otherLog = path.join(other.path(), path.basename(daemonLaunchLogPath()));
		await fs.writeFile(daemonLaunchLogPath(), "", { mode: 0o600 });
		await fs.writeFile(otherLog, "", { mode: 0o600 });
		try {
			const noting = noteLaunchedDaemon(pin(daemon.pid));
			process.env[DAEMON_DIR_ENV] = other.path();
			await noting;
		} finally {
			process.env[DAEMON_DIR_ENV] = launchDir;
			daemon.stdin.end();
			await daemon.exited;
		}
		expect(await Bun.file(daemonLaunchClaimPath()).exists()).toBe(true);
		expect((await fs.readFile(daemonLaunchLogPath(), "utf8")).split("\n").filter(Boolean)).toHaveLength(1);
		expect(await fs.readdir(other.path())).toEqual([path.basename(otherLog)]);
		expect(await fs.readFile(otherLog, "utf8")).toBe("");
	});

	it("names the daemon by the mark it was held with, also once it exited and its pid is free", async () => {
		const daemon = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
		const held = pin(daemon.pid);
		const startMark = held.startMark;
		expect(startMark).toEqual(expect.any(String));
		daemon.stdin.end();
		await daemon.exited;
		await fs.writeFile(daemonLaunchLogPath(), "", { mode: 0o600 });

		// Reaped, the daemon's pid names no process, or one started since: only the held reference knows its mark.
		await noteLaunchedDaemon(held);

		const lines = (await fs.readFile(daemonLaunchLogPath(), "utf8")).split("\n").filter(Boolean);
		expect(lines.map(line => JSON.parse(line))).toEqual([{ pid: daemon.pid, startMark }]);
	});

	/**
	 * Runs `noteLaunchedDaemon` for its own process in a child whose daemon dir is `dir`, after `setup`. The child's exit
	 * code, or `"hung"` when it had not exited after 10 s (it is killed then): a blocked open holds its whole thread.
	 */
	async function noteInChild(dir: string, setup: string): Promise<number | "hung"> {
		const launchModule = path.join(import.meta.dir, "..", "..", "src", "daemon", "launch.ts");
		const nativesEntry = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				[
					setup,
					`const { noteLaunchedDaemon } = await import(${JSON.stringify(launchModule)});`,
					`const { Process } = await import(${JSON.stringify(nativesEntry)});`,
					"await noteLaunchedDaemon(Process.fromPid(process.pid));",
				].join("\n"),
			],
			{ env: { ...process.env, [DAEMON_DIR_ENV]: dir }, stdio: ["ignore", "ignore", "ignore"] },
		);
		const result = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "hung" as const)]);
		if (result === "hung") child.kill("SIGKILL");
		return result;
	}

	it.skipIf(process.platform === "win32")(
		"writes the claim without waiting on a FIFO in the launch log's place",
		async () => {
			using dir = TempDir.createSync("omp-launch-fifo-");
			expect(Bun.spawnSync(["mkfifo", dir.join(path.basename(daemonLaunchLogPath()))]).exitCode).toBe(0);

			expect(await noteInChild(dir.path(), "")).toBe(0);
			expect(await fs.readFile(dir.join(path.basename(daemonLaunchClaimPath())), "utf8")).toContain('"pid"');
		},
	);

	it("writes the claim when closing the launch log fails", async () => {
		using dir = TempDir.createSync("omp-launch-close-");
		const log = dir.join(path.basename(daemonLaunchLogPath()));
		await fs.writeFile(log, "", { mode: 0o600 });
		// Only the close of the descriptor opened on the log fails: other files the child opens close as usual.
		const failClose = [
			'const fs = require("node:fs");',
			"const open = fs.openSync;",
			"const close = fs.closeSync;",
			"let logFd;",
			"fs.openSync = (file, ...rest) => {",
			"\tconst fd = open(file, ...rest);",
			`\tif (require("node:path").basename(String(file)) === ${JSON.stringify(path.basename(log))}) logFd = fd;`,
			"\treturn fd;",
			"};",
			"fs.closeSync = fd => {",
			"\tclose(fd);",
			'\tif (fd === logFd) throw new Error("close failed");',
			"};",
		].join("\n");

		expect(await noteInChild(dir.path(), failClose)).toBe(0);
		expect(await fs.readFile(dir.join(path.basename(daemonLaunchClaimPath())), "utf8")).toContain('"pid"');
		expect((await fs.readFile(log, "utf8")).split("\n").filter(Boolean)).toHaveLength(1);
	});
});

describe("liveHandover", () => {
	async function writeHandover(pid: number, startedAt: number | undefined, at: number): Promise<void> {
		await Bun.write(daemonHandoverPath(), JSON.stringify({ pid, startedAt, at }));
	}

	it("reports a fresh record naming a live process", async () => {
		await writeHandover(process.pid, processStartTime(process.pid), Date.now());
		expect((await liveHandover())?.pid).toBe(process.pid);
	});

	it("ignores a missing, stale or dead record", async () => {
		expect(await liveHandover()).toBeUndefined();
		await writeHandover(process.pid, processStartTime(process.pid), Date.now() - 120_000);
		expect(await liveHandover()).toBeUndefined();
		const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
		const startedAt = processStartTime(child.pid);
		await child.exited;
		await writeHandover(child.pid, startedAt, Date.now());
		expect(await liveHandover()).toBeUndefined();
	});
});
