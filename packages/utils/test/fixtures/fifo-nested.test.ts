/**
 * Rows that need BOTH a test runner and a process of their own.
 *
 * A runner, because they replace `fs.openSync` and `fs.fstatSync`: a module namespace binding
 * cannot be assigned or redefined from ordinary code, and `spyOn` is the runner's. A process of
 * their own, because what they exercise moves fd 2 or can block a synchronous syscall, and
 * either would take the whole suite with it.
 *
 * So this file is a nested runner: `../logger-rotating-file-fifo.test.ts` and
 * `../stderr-guard-fifo.test.ts` spawn `bun test` on it, with its stderr on a file of its own,
 * and bound it from outside. It is gated on {@link NESTED} so an ordinary `bun test` of this
 * package skips it rather than running these in the parent runner's process.
 */
import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as logger from "../../src/logger";
import { RotatingFileSink } from "../../src/logger/rotating-file";
import { restoreTerminalStderr, setStderrRedirectTarget, suppressTerminalStderr } from "../../src/stderr-guard";

/**
 * Set by the parent that spawns this file; unset in an ordinary run, where every row skips.
 * The name carries no `OMP_`/`PI_` prefix on purpose: `scripts/test-preload.ts` removes those
 * from a test's environment, so a gate under one of them would read unset in every nested run
 * and every row would skip while the file reported success.
 */
const NESTED = process.env.FIFO_NESTED_ROWS === "1";

function workDir(name: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `fifo-nested-${name}-`));
}

/** A sibling process puts a FIFO nobody reads at `name`, moving any file there aside first. */
function fifoAt(name: string, away: string): string {
	execFileSync("/bin/sh", ["-c", '[ -e "$1" ] && mv -- "$1" "$2"; mkfifo -- "$1"', "sh", name, away]);
	return name;
}

/** A sibling process puts an empty regular file at `name`, moving any file there aside first. */
function fileAt(name: string, away: string): string {
	execFileSync("/bin/sh", ["-c", '[ -e "$1" ] && mv -- "$1" "$2"; : > "$1"', "sh", name, away]);
	return name;
}

/** Whether `name` is the file fd 2 is open on right now. */
function fd2Is(name: string): boolean {
	try {
		const named = fs.statSync(name);
		const seen = fs.fstatSync(2);
		return named.dev === seen.dev && named.ino === seen.ino;
	} catch {
		return false;
	}
}

/** Whatever the pipe holds now, or `""`; a nonblocking reader never waits for more. */
function drain(reader: number): string {
	const buf = Buffer.allocUnsafe(4096);
	try {
		return buf.subarray(0, fs.readSync(reader, buf, 0, buf.length, null)).toString("utf8");
	} catch {
		// EAGAIN: the pipe holds nothing, which is the answer these rows are asking for.
		return "";
	}
}

test.skipIf(!NESTED)("an append descriptor whose type cannot be read is refused, not used", () => {
	// THE CHECK'S OWN ERROR PATH, which is where a guard like this fails open. An `fstat` that
	// throws says "I could not read what this is", and that is not "it is a file": a descriptor
	// kept on that reading is the unverified descriptor the check exists to refuse, and the
	// records then go into the pipe exactly as they would with no check at all.
	const dir = workDir("sink-eio");
	const sink = new RotatingFileSink({
		directory: dir,
		filenamePrefix: "omp",
		filenameSuffix: "1",
		maxBytes: 1_000_000,
		maxFiles: 5,
	});
	expect(sink.write("first", true)).toBe("written");
	const active = sink.activePath ?? "";
	fifoAt(active, path.join(dir, "moved.log"));
	const reader = fs.openSync(active, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);

	const realFstatSync = fs.fstatSync as unknown as (...args: never[]) => fs.Stats;
	let calls = 0;
	let injected = false;
	const spy = spyOn(fs, "fstatSync").mockImplementation(((...args: unknown[]): fs.Stats => {
		calls++;
		// Call 1 is `#holdsPath`'s mismatch reading, which must land so the flush reaches the
		// reopen at all; call 2 is the type check this row is about.
		if (calls === 2) {
			injected = true;
			throw Object.assign(new Error("EIO: i/o error, fstat"), { code: "EIO" });
		}
		return realFstatSync(...(args as never[]));
	}) as unknown as typeof fs.fstatSync);
	let answer: string | undefined;
	try {
		answer = sink.write("second", true);
	} catch {
		// A refused open throws, as an unopenable active pathname always has.
	} finally {
		spy.mockRestore();
	}

	// The injection really landed, so the row cannot pass because nothing was injected.
	expect(injected).toBe(true);
	expect(answer).not.toBe("written");
	expect(drain(reader)).toBe("");
	fs.closeSync(reader);
	fs.rmSync(dir, { recursive: true, force: true });
});

test.skipIf(!NESTED)("a redirect descriptor whose type cannot be read is refused, not used", () => {
	// The same error path in the stderr guard, where keeping the descriptor points fd 2 — this
	// process's raw diagnostics and those of every child that inherits it — into the pipe.
	const dir = workDir("guard-eio");
	const first = fileAt(path.join(dir, "first.log"), path.join(dir, "a.moved"));
	expect(suppressTerminalStderr({ force: true, redirectPath: first })).toBe(true);
	const fifo = fifoAt(path.join(dir, "second.log"), path.join(dir, "b.moved"));
	const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);

	let injected = false;
	const spy = spyOn(fs, "fstatSync").mockImplementation((() => {
		// The guard takes exactly one `fstat`, of the descriptor it just opened.
		injected = true;
		throw Object.assign(new Error("EIO: i/o error, fstat"), { code: "EIO" });
	}) as unknown as typeof fs.fstatSync);
	try {
		setStderrRedirectTarget(fifo);
	} finally {
		spy.mockRestore();
	}

	expect(injected).toBe(true);
	// fd 2 stays where it was, which is what this function's contract already promises for an
	// open that did not succeed.
	expect(fd2Is(first)).toBe(true);
	expect(fd2Is(fifo)).toBe(false);
	process.stderr.write("a line fd 2 must not send into the pipe\n");
	expect(drain(reader)).toBe("");
	fs.closeSync(reader);
	restoreTerminalStderr();
	fs.rmSync(dir, { recursive: true, force: true });
});

test.skipIf(!NESTED)("the logger's own rotation wiring reaches the guarded open", () => {
	// WHAT THIS ROW ADDS over `../stderr-guard-fifo.test.ts`'s callback rows: those supply
	// `onRotate` themselves, so they prove the race between the sink's check and the callback's
	// open but would stay green if `logger.ts` stopped wiring `setStderrRedirectTarget` in. This
	// one goes through `logger.setTransports`, so it is the row that would notice.
	// THE SECOND WINDOW, through the live wiring. `RotatingFileSink.#openFd` validates the
	// descriptor IT opened and then hands the PATHNAME to `onRotate`, which `logger.ts` wires to
	// `setStderrRedirectTarget`; that callback opens the name AGAIN. The spy re-points the name
	// in between — after the sink's append open has returned and before the callback runs — so
	// the sink's check passes on a regular file and the callback is the one that meets the FIFO.
	// No check inside the sink can cover this, which is why the guard's own is not duplication.
	const dir = workDir("second-window");
	logger.setTransports({ console: false, file: dir });
	logger.error("a record that chooses the name");
	logger.flush();
	const active = logger.activeLogPath() ?? "";
	expect(suppressTerminalStderr({ force: true, redirectPath: active })).toBe(true);
	expect(fd2Is(active)).toBe(true);
	// Send the next flush down the reopen path: the name must hold a file the descriptor is not.
	fileAt(active, path.join(dir, "a.moved"));

	const realOpenSync = fs.openSync as unknown as (...args: never[]) => number;
	const writeBits = fs.constants.O_WRONLY | fs.constants.O_RDWR;
	let swapped = false;
	let reader: number | undefined;
	const spy = spyOn(fs, "openSync").mockImplementation(((...args: unknown[]): number => {
		const fd = realOpenSync(...(args as never[]));
		const flags = args[1];
		if (!swapped && args[0] === active && typeof flags === "number" && (flags & writeBits) !== 0) {
			swapped = true;
			fifoAt(active, path.join(dir, "b.moved"));
			// A reader, so the callback's own open would SUCCEED rather than block: this row is
			// about the type check, not about the nonblocking flag.
			reader = realOpenSync(active as never, (fs.constants.O_RDONLY | fs.constants.O_NONBLOCK) as never);
		}
		return fd;
	}) as unknown as typeof fs.openSync);
	try {
		logger.error("a record whose flush reopens the name");
		logger.flush();
	} catch {
		// The sink's own answer is not this row's subject; fd 2 is.
	} finally {
		spy.mockRestore();
	}

	// The swap really happened, so the row cannot pass because nothing moved.
	expect(swapped).toBe(true);
	expect(fs.statSync(active).isFIFO()).toBe(true);
	expect(fd2Is(active)).toBe(false);
	process.stderr.write("a line fd 2 must not send into the pipe\n");
	if (reader !== undefined) {
		expect(drain(reader)).toBe("");
		fs.closeSync(reader);
	}
	restoreTerminalStderr();
	logger.setTransports({ console: false, file: false });
	fs.rmSync(dir, { recursive: true, force: true });
});
