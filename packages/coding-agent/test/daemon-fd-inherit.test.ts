// Integration test with real processes (ts-no-test-timers exception: the short polls read kernel
// state, a flock and the exit of processes this test did not start directly, which no event
// reports): an omp worker that outlives the process that started it must not keep a descriptor of
// that process other than 0-2. `flock(1)` runs its command with the lock on a descriptor that has
// no close-on-exec flag; an omp started that way that leaves a worker behind must not leave the
// lock held after it exits, nor keep any other file of its starter open. Linux only: the checks
// read /proc and call flock(2) through libc.
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { dlopen, FFIType } from "bun:ffi";
import { TempDir } from "@oh-my-pi/pi-utils";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
const STARTER = path.join(import.meta.dir, "fixtures", "daemon-fd-inherit-starter.ts");
const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");
/** How long the lock may stay held after the starter exits. */
const LOCK_FREE_WITHIN_MS = 3_000;

const libc =
	process.platform === "linux"
		? dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } })
		: undefined;

/** Whether another open of `file` can take an exclusive flock now. */
function lockIsFree(file: string): boolean {
	const fd = fs.openSync(file, "r");
	try {
		if (libc!.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) return false;
		libc!.symbols.flock(fd, LOCK_UN);
		return true;
	} finally {
		fs.closeSync(fd);
	}
}

async function waitForFreeLock(file: string): Promise<boolean> {
	const deadline = performance.now() + LOCK_FREE_WITHIN_MS;
	while (performance.now() < deadline) {
		if (lockIsFree(file)) return true;
		await Bun.sleep(50);
	}
	return lockIsFree(file);
}

/** `pid` and every live descendant, read from /proc. */
function processTree(pid: number): number[] {
	const found = [pid];
	for (let i = 0; i < found.length; i++) {
		let tasks: string[];
		try {
			tasks = fs.readdirSync(`/proc/${found[i]}/task`);
		} catch {
			continue;
		}
		for (const task of tasks) {
			try {
				const children = fs.readFileSync(`/proc/${found[i]}/task/${task}/children`, "utf8").trim();
				if (children) found.push(...children.split(/\s+/).map(Number));
			} catch {}
		}
	}
	return found;
}

/** Descriptor number -> target for every descriptor `pid` holds; empty once `pid` is gone. */
function descriptors(pid: number): Map<number, string> {
	const held = new Map<number, string>();
	let names: string[];
	try {
		names = fs.readdirSync(`/proc/${pid}/fd`);
	} catch (error) {
		// Exited since the tree was read: it holds nothing. Any other failure would hide a leak.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return held;
		throw error;
	}
	for (const name of names) {
		try {
			held.set(Number(name), fs.readlinkSync(`/proc/${pid}/fd/${name}`));
		} catch {}
	}
	return held;
}

/** The last word of `pid`'s cmdline, which names the worker: its selector or the unit's key. */
function workerName(pid: number): string | undefined {
	try {
		return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").findLast(Boolean);
	} catch {
		return undefined;
	}
}

/** The descriptors above 2 that processes of `tree` hold on `target`. */
function holders(tree: number[], target: string): { pid: number; fd: number; worker: string | undefined }[] {
	return tree.flatMap(member =>
		[...descriptors(member)]
			.filter(([fd, held]) => fd > 2 && held === target)
			.map(([fd]) => ({ pid: member, fd, worker: workerName(member) })),
	);
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Live processes whose environment holds `entry`: what a failed start may have left behind. */
function processesWithEnv(entry: string): number[] {
	const needle = Buffer.from(`\0${entry}\0`);
	const found: number[] = [];
	for (const name of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		try {
			if (Buffer.concat([Buffer.from("\0"), fs.readFileSync(`/proc/${name}/environ`)]).includes(needle)) {
				found.push(Number(name));
			}
		} catch {}
	}
	return found;
}

/** Sends `signal` to `pid`; false when it has already exited. */
function send(pid: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(pid, signal);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

/** Stop each pid (TERM, then KILL after 5 s); returns the pids it signalled. */
async function stopAll(pids: number[]): Promise<number[]> {
	const stopped = pids.filter(pid => send(pid, "SIGTERM"));
	const deadline = performance.now() + 5_000;
	while (performance.now() < deadline && stopped.some(alive)) await Bun.sleep(50);
	for (const pid of stopped) if (alive(pid)) send(pid, "SIGKILL");
	return stopped;
}

/** A worker the starter left running. */
interface Run {
	/** The file the test gave the starter as its descriptor 3. */
	file: string;
	/** That descriptor's target, as /proc names it. */
	inherited: string;
	/** The worker and its live descendants. */
	tree: number[];
}

/**
 * Runs the starter in `mode` with a new file as its descriptor 3 (`lock`: the starter flocks it),
 * checks that the worker it leaves runs and its cmdline holds `marker`, then runs `check` on it.
 * Stops the worker's tree, and any process left with the run's daemon directory, in every case.
 */
async function withWorker(
	mode: string,
	variant: "lock" | "host",
	marker: string,
	check: (run: Run) => void | Promise<void>,
): Promise<void> {
	using dir = TempDir.createSync(`@omp-fd-inherit-${mode}-`);
	const file = path.join(dir.path(), variant);
	const env: Record<string, string | undefined> = {
		...process.env,
		OMP_DAEMON_DIR: path.join(dir.path(), "daemon"),
		// The daemon outlives the starter's connection; the test stops it by pid.
		OMP_DAEMON_IDLE_GRACE_MS: "60000",
	};
	delete env.OMP_DAEMON_TCP;
	let tree: number[] = [];
	try {
		const fd = fs.openSync(file, "w");
		let starter: Bun.Subprocess<"ignore", "pipe", "pipe">;
		try {
			starter = Bun.spawn([process.execPath, STARTER, mode, dir.path(), variant], {
				cwd: PACKAGE_ROOT,
				env,
				stdio: ["ignore", "pipe", "pipe", fd],
			});
		} finally {
			fs.closeSync(fd);
		}
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(starter.stdout).text(),
			new Response(starter.stderr).text(),
			starter.exited,
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: expect.any(String) });
		const report = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { pid?: number; inherited?: string };
		// The starter held the file on the descriptor the scan looks for.
		expect(report.inherited).toBe(fs.realpathSync(file));
		expect(report.pid).toBeNumber();
		const pid = report.pid!;
		expect(alive(pid)).toBe(true);
		expect(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")).toContain(marker);
		tree = processTree(pid);
		// Enumerated something: the worker's own 0-2 at least.
		expect(descriptors(pid).size).toBeGreaterThanOrEqual(3);
		await check({ file, inherited: report.inherited!, tree });
	} finally {
		const daemonDirEntry = `OMP_DAEMON_DIR=${env.OMP_DAEMON_DIR}`;
		const strays = processesWithEnv(daemonDirEntry).filter(pid => pid !== process.pid && !tree.includes(pid));
		const members = tree.map(member => `${member}:${workerName(member)}`);
		const stopped = await stopAll([...tree.toReversed(), ...strays]);
		console.log(
			`daemon-fd-inherit ${mode} ${variant}: tree ${JSON.stringify(members)} strays ${JSON.stringify(strays)} stopped ${JSON.stringify(stopped)}`,
		);
	}
}

describe.skipIf(process.platform !== "linux")("detached omp workers do not keep their starter's descriptors", () => {
	it("detects a held lock (control)", () => {
		using dir = TempDir.createSync("@omp-fd-inherit-control-");
		const file = path.join(dir.path(), "lock");
		const fd = fs.openSync(file, "w");
		try {
			expect(libc!.symbols.flock(fd, LOCK_EX | LOCK_NB)).toBe(0);
			expect(lockIsFree(file)).toBe(false);
		} finally {
			fs.closeSync(fd);
		}
		expect(lockIsFree(file)).toBe(true);
	});

	// Mode, a word the worker's cmdline holds, and how many processes its tree holds at the check:
	// in `daemon-units` the daemon also runs a pipe, a PTY and a detached unit and the embed worker.
	for (const [mode, marker, processes] of [
		["daemon", "__omp_worker_daemon", 1],
		["daemon-units", "__omp_worker_daemon", 5],
		["detached", "fd-detached-worker", 1],
		["managed-child", "fd-managed-child", 1],
	] as const) {
		it(`${mode}: frees the starter's lock when the starter exits`, async () => {
			await withWorker(mode, "lock", marker, async run => {
				expect(run.tree.length).toBeGreaterThanOrEqual(processes);
				const lockFree = await waitForFreeLock(run.file);
				expect({ lockFree, leaks: holders(run.tree, run.inherited) }).toEqual({ lockFree: true, leaks: [] });
			});
		}, 60_000);
	}

	// A plain file, not a lock: the daemon, the pipe unit and the embed worker it starts through the
	// native pipe spawn, and a child of that spawn started directly, must not hold it open.
	for (const [mode, marker, workers] of [
		["daemon-units", "__omp_worker_daemon", ["__omp_worker_daemon", "fd-pipe", "__omp_worker_mnemopi_embed"]],
		["managed-child", "fd-managed-child", ["fd-managed-child"]],
	] as const) {
		it(`${mode}: keeps no host file of the starter open`, async () => {
			await withWorker(mode, "host", marker, run => {
				expect(run.tree.map(workerName)).toEqual(expect.arrayContaining([...workers]));
				expect(holders(run.tree, run.inherited)).toEqual([]);
			});
		}, 60_000);
	}
});
