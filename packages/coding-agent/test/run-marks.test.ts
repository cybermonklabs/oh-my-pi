/**
 * The liveness scan of `helpers/run-marks.ts` on this host (Linux reads `/proc`, macOS the kernel's process table), and
 * on Linux on a process mid-exec and on one with an empty environment. The processes run on the OS clock, so each
 * window here is real time.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	type EnvironFs,
	environOf,
	holdsMark,
	MARK_ENV,
	markedPids,
	readEnvironFile,
	survivorsAfter,
} from "./helpers/run-marks";

// Planted fault: a scan that reads no environment (or reads it as empty) finds no marked process, and the first check
// fails; one that matches a mark by its prefix finds the process with another mark.
describe.skipIf(process.platform === "win32")("the liveness scan on this host", () => {
	test("finds the marked processes, a shell's child too, in sessions of their own until they are gone, and no process with another mark", async () => {
		const mark = crypto.randomUUID();
		const start = (argv: string[], value: string) =>
			spawn(argv[0]!, argv.slice(1), { env: { ...Bun.env, [MARK_ENV]: value }, detached: true, stdio: "ignore" });
		// The shell runs `sleep` as a child of its own: `; :` keeps it from running the last command in its place.
		const children = [
			start([process.execPath, "-e", "setInterval(() => {}, 60_000)"], mark),
			start(["sleep", "60"], mark),
			start(["/bin/sh", "-c", "sleep 60; :"], mark),
			start(["sleep", "60"], `${mark}0`),
		];
		const marked = children.slice(0, 3).map(child => child.pid!);
		const other = children[3]!.pid!;
		const endGroups = (pids: number[]) => {
			for (const pid of pids) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
			}
		};
		try {
			const reading = (found: number[]) => ({
				count: found.length,
				missing: marked.filter(pid => !found.includes(pid)),
				other: found.includes(other),
			});
			const expected = { count: 4, missing: [], other: false };
			let seen = reading(markedPids(mark));
			for (const deadline = Date.now() + 5_000; !Bun.deepEquals(seen, expected) && Date.now() < deadline;) {
				await Bun.sleep(25);
				seen = reading(markedPids(mark));
			}
			expect(seen).toEqual(expected);

			endGroups(marked);
			expect(await survivorsAfter(mark, 3_000)).toEqual([]);
		} finally {
			endGroups([...marked, other]);
		}
	}, 15_000);
});

/** Whether process `pid` still runs: its stat reads, and not as a zombie's. */
function running(pid: number): boolean {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "latin1");
		return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
	} catch {
		return false;
	}
}

describe.skipIf(process.platform !== "linux")("the liveness scan", () => {
	let tmp: TempDir;
	beforeAll(() => {
		tmp = TempDir.createSync("omp-run-marks-");
	});
	afterAll(() => {
		tmp.removeSync();
	});

	// The process runs its own script again and again (`exec "$0"`) with an environment of about 1 MB that ends with
	// the mark, so many reads find it mid-exec: from the exec's switch to the new memory until the exec sets up the new
	// stack, its environment reads empty, and its new command line can show first; and a read in parts that the exec
	// ends early lacks the mark. The reads run for 2 s.
	// Planted fault: an empty read of a process whose command line is set is final (RM1), so a read misses the mark.
	// The next test serves the read in parts that an exec ends early with fake file calls, so its faults fail on every
	// run.
	test("reads the mark of a process that runs itself again and again, at every read", async () => {
		const script = tmp.join("exec-self.sh");
		fs.writeFileSync(script, `#!/bin/sh\nexec "$0" "$@"\n`, { mode: 0o755 });
		const mark = crypto.randomUUID();
		const env: Record<string, string | undefined> = {};
		for (let i = 0; i < 23_000; i++) env[`FILL_${i}`] = "0123456789abcdef0123456789abcdef";
		Object.assign(env, Bun.env, { [MARK_ENV]: mark });
		const proc = Bun.spawn([script], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		try {
			// The reads start once the process runs the script: Bun.spawn returns when the child releases the memory it
			// shares with this process, before its exec switches to memory of its own, and until then the child reads
			// with this process's environment (seen here: a child still in that state for all of the 2 s).
			while (!fs.readFileSync(`/proc/${proc.pid}/cmdline`, "latin1").includes(script)) await Bun.sleep(5);
			const missed: number[] = [];
			let reads = 0;
			for (const end = performance.now() + 2_000; performance.now() < end; reads++) {
				if (!holdsMark(environOf(String(proc.pid)), mark)) missed.push(reads);
			}
			expect({ missed, running: running(proc.pid) }).toEqual({ missed: [], running: true });
			expect(reads).toBeGreaterThan(10);
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
		}
	}, 15_000);

	// The process has an empty environment, so every read of it is empty: the scan reads it again until its deadline,
	// 1 s, and then reads it as unmarked.
	// Planted fault: an environment still empty at the deadline makes the scan throw.
	test("reads a live process with an empty environment as unmarked once the scan's deadline passed", async () => {
		const sleep = Bun.which("sleep") ?? "/bin/sleep";
		const proc = Bun.spawn([sleep, "30"], { env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		try {
			// Control: the process runs sleep (until its exec switches memory, a spawned child reads with the
			// environment of this process, as in the test above), and its environment reads empty.
			while (fs.readFileSync(`/proc/${proc.pid}/cmdline`, "latin1").split("\0")[0] !== sleep) await Bun.sleep(5);
			expect(fs.readFileSync(`/proc/${proc.pid}/environ`, "latin1")).toBe("");
			const started = performance.now();
			expect(markedPids(crypto.randomUUID())).toEqual([]);
			expect(performance.now() - started).toBeGreaterThanOrEqual(1_000);
		} finally {
			proc.kill("SIGKILL");
			await proc.exited;
		}
	}, 15_000);

	// Fake file calls serve an exec that the process runs right after the scan opened its environment file: the first
	// read of that descriptor gets what the buffer holds of the environment before the exec, and every later read of it
	// gets nothing (the kernel reads the dropped memory as the end of the file), while a descriptor opened after the
	// exec reads the whole environment. The environment is longer than the first read, and its mark comes last.
	// Planted faults: the environment read in parts from one descriptor (RM3), or a read that fills the buffer taken
	// as the whole environment (RM4), so the read lacks the mark.
	test("reads a whole environment when an exec ends the reads of the descriptor opened first", () => {
		const mark = crypto.randomUUID();
		let environ = "";
		let opened = 0;
		const ended = new Set<number>();
		const io: EnvironFs = {
			openSync: () => ++opened,
			readSync(fd, buffer, offset, length, position) {
				environ ||= `FILL=${"0".repeat(length)}\0${MARK_ENV}=${mark}\0`;
				if (ended.has(fd)) return 0;
				if (fd === 1) ended.add(fd);
				return buffer.write(environ.slice(position, position + length), offset, "latin1");
			},
			closeSync() {},
		};

		const read = readEnvironFile("environ", io) ?? "";
		expect(holdsMark(read, mark)).toBe(true);
		expect(read.length).toBe(environ.length);
	});
});
