import { afterEach, describe, expect, it } from "bun:test";
import { dlopen, FFIType, ptr } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { STREAM_RESET } from "@oh-my-pi/pi-tui/driver/output/ansi";

const FIXTURE = path.join(import.meta.dir, "fixtures", "stalled-terminal-quit.ts");
// Current input-driver restore: bracketed paste and enhanced paste off.
const STOP_RESTORE = "\x1b[?2004l\x1b[?5522l";
const HINT = "Resume this session with";
const TITLE_RESTORE = "\x1b]0;\x07\x1b[23;2t";

/**
 * No pseudo-terminal here (Windows, a libc under another name such as musl's,
 * or no /dev/ptmx or devpts): skip.
 */
function canOpenPty(): boolean {
	if (process.platform === "win32") return false;
	try {
		const { master, slave } = openPty();
		fs.closeSync(slave);
		fs.closeSync(master);
		return true;
	} catch {
		return false;
	}
}

/**
 * A pseudo-terminal whose output reaches the test only once it starts reading
 * the master: until then a writer blocks when the PTY buffer fills, as it
 * does on a terminal that stopped reading.
 */
function openPty(): { master: number; slave: number } {
	const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
		grantpt: { args: [FFIType.i32], returns: FFIType.i32 },
		unlockpt: { args: [FFIType.i32], returns: FFIType.i32 },
		ptsname_r: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
	});
	try {
		const { O_RDWR, O_NOCTTY } = fs.constants;
		const master = fs.openSync("/dev/ptmx", O_RDWR | O_NOCTTY);
		const name = Buffer.alloc(256);
		if (
			libc.symbols.grantpt(master) !== 0 ||
			libc.symbols.unlockpt(master) !== 0 ||
			libc.symbols.ptsname_r(master, ptr(name), name.length) !== 0
		) {
			fs.closeSync(master);
			throw new Error("could not set up a pseudo-terminal");
		}
		const slave = fs.openSync(name.toString("utf8", 0, name.indexOf(0)), O_RDWR | O_NOCTTY);
		return { master, slave };
	} finally {
		libc.close();
	}
}

/** Read the terminal until every writer has closed it. */
function readTerminal(master: number): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	let text = "";
	const stream = fs.createReadStream("", { fd: master, autoClose: false });
	stream.on("data", chunk => {
		text += Buffer.from(chunk).toString("latin1");
	});
	stream.on("end", () => resolve(text));
	// A PTY master reads EIO once the last slave descriptor closes.
	stream.on("error", err => ((err as NodeJS.ErrnoException).code === "EIO" ? resolve(text) : reject(err)));
	return promise;
}

/**
 * Whether `signal` settles before `ms` pass. The deadlines are real time on
 * purpose: the child runs against a real terminal it cannot see stalling.
 */
function within<T>(signal: Promise<T>, ms: number): Promise<T | "timeout"> {
	return Promise.race([signal, Bun.sleep(ms).then(() => "timeout" as const)]);
}

describe.skipIf(!canOpenPty())("quitting while the terminal is not reading", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	});

	it("waits for the terminal, then gives it the restore before the resume hint", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-stalled-quit-"));
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const { master, slave } = openPty();
		cleanups.push(() => fs.closeSync(master));
		const shutdownStarted = Promise.withResolvers<true>();
		const exitCleanupReached = Promise.withResolvers<true>();
		const child = Bun.spawn([process.execPath, FIXTURE, dir], {
			cwd: process.cwd(),
			// The real process driver paints to a stalled PTY while stdin stays piped,
			// so no raw-mode syscall can accidentally provide the output-drain guarantee.
			env: { PATH: Bun.env.PATH ?? "", HOME: dir, TERM: "xterm-256color", LANG: "C.UTF-8" },
			stdin: "pipe",
			stdout: slave,
			stderr: slave,
			ipc(message) {
				if (message === "shutdown") shutdownStarted.resolve(true);
				if (message === "exit-cleanup") exitCleanupReached.resolve(true);
			},
		});
		cleanups.push(() => child.kill());
		fs.closeSync(slave);
		const exited = child.exited.then(() => "exited" as const);

		// Nothing reads the terminal until the checks below are done.
		const started = await within(Promise.race([shutdownStarted.promise, exited]), 60_000);
		// The asynchronous terminal stop waits for the restore before the quit prints its hint.
		const stillRunning = await within(exited, 5_000);
		const output = await readTerminal(master);
		const reachedExitCleanup = await within(exitCleanupReached.promise, 1_000);
		const exitCode = await child.exited;

		expect(output).toContain(HINT);
		expect(started).toBe(true);
		const hintAt = output.indexOf(HINT);
		expect(output.slice(hintAt)).not.toContain("x".repeat(64));
		const restoreAt = output.indexOf(STOP_RESTORE);
		expect(restoreAt).toBeGreaterThan(-1);
		expect(restoreAt).toBeLessThan(hintAt);
		const titleAt = output.indexOf(TITLE_RESTORE);
		expect(output).toContain("\x1b[22;2t");
		expect(titleAt).toBeGreaterThan(-1);
		expect(titleAt).toBeLessThan(restoreAt);
		expect(reachedExitCleanup).toBe(true);
		expect(stillRunning).toBe("timeout");
		expect(exitCode).toBe(0);
	}, 180_000);

	it.each([
		["exit", 0],
		["signal", 143],
		["fatal", 1],
	] as const)(
		"drains restoration synchronously on %s beyond the cleanup deadline",
		async (exitPath, expectedCode) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-stalled-exit-"));
			cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
			const { master, slave } = openPty();
			cleanups.push(() => fs.closeSync(master));
			const shutdownStarted = Promise.withResolvers<true>();
			const child = Bun.spawn([process.execPath, FIXTURE, dir, exitPath], {
				cwd: process.cwd(),
				// Piped stdin prevents tcsetattr(TCSADRAIN) from supplying the drain.
				env: { PATH: Bun.env.PATH ?? "", HOME: dir, TERM: "xterm-256color", LANG: "C.UTF-8" },
				stdin: "pipe",
				stdout: slave,
				stderr: slave,
				ipc(message) {
					if (message === "shutdown") shutdownStarted.resolve(true);
				},
			});
			cleanups.push(() => child.kill());
			fs.closeSync(slave);
			const exited = child.exited.then(() => "exited" as const);
			const started = await within(Promise.race([shutdownStarted.promise, exited]), 60_000);
			// Longer than postmortem's 10 s pass deadline and fatal forced-exit timer.
			const stillRunning = await within(exited, 12_000);
			const output = await readTerminal(master);
			const code = await child.exited;
			const restoreAt = output.indexOf(STOP_RESTORE);
			const reportAt = output.indexOf("terminal exit boundary");
			expect(started).toBe(true);
			expect(stillRunning).toBe("timeout");
			expect(restoreAt).toBeGreaterThan(-1);
			expect(reportAt).toBeGreaterThan(restoreAt);
			const acceptedAt = output.replaceAll(STREAM_RESET, "").indexOf("x".repeat(4 * 1024 * 1024));
			expect(acceptedAt).toBeGreaterThan(-1);
			expect(output.slice(reportAt)).not.toContain("x".repeat(64));
			expect(code).toBe(expectedCode);
		},
		180_000,
	);

	it.each([
		["stop-exit", 0],
		["stop-signal", 143],
		["stop-fatal", 1],
	] as const)(
		"drains the released ordinary hand-back on %s beyond the cleanup deadline",
		async (exitPath, expectedCode) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-stalled-handoff-"));
			cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
			const { master, slave } = openPty();
			cleanups.push(() => fs.closeSync(master));
			// Raw-mode release acts on a different PTY, so it cannot drain the stalled output.
			const input = openPty();
			cleanups.push(() => fs.closeSync(input.master));
			const handoffPending = Promise.withResolvers<true>();
			const child = Bun.spawn([process.execPath, FIXTURE, dir, exitPath], {
				cwd: process.cwd(),
				env: { PATH: Bun.env.PATH ?? "", HOME: dir, TERM: "xterm-256color", LANG: "C.UTF-8" },
				stdin: input.slave,
				stdout: slave,
				stderr: slave,
				ipc(message) {
					if (message === "handoff-pending") handoffPending.resolve(true);
				},
			});
			cleanups.push(() => child.kill());
			fs.closeSync(slave);
			fs.closeSync(input.slave);
			const exited = child.exited.then(() => "exited" as const);
			const reachedHandoff = await within(Promise.race([handoffPending.promise, exited]), 60_000);
			const stillRunning = await within(exited, 12_000);
			const output = await readTerminal(master);
			const code = await child.exited;
			const restoreAt = output.indexOf(STOP_RESTORE);
			const reportAt = output.indexOf("terminal exit boundary");
			expect(reachedHandoff).toBe(true);
			expect(stillRunning).toBe("timeout");
			expect(output).toContain(STREAM_RESET);
			expect(output).toContain("\x1b[?25h");
			expect(restoreAt).toBeGreaterThan(-1);
			expect(reportAt).toBeGreaterThan(restoreAt);
			expect(output.slice(reportAt)).not.toContain("x".repeat(64));
			expect(code).toBe(expectedCode);
		},
		180_000,
	);
});
