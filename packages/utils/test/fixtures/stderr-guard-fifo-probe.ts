/**
 * Child-process probe for the stderr guard's two opens of the log pathname.
 *
 * IT MUST BE A CHILD, and not only because the opens are synchronous: the guard points fd 2 away
 * from the terminal, so a case that ran here would redirect the test runner's own stderr. The
 * caller (`../stderr-guard-fifo.test.ts`) bounds this process from outside and reads its stdout.
 *
 * Each scenario prints one JSON line on stdout and exits 0. fd 2's target is read as a dev/ino
 * pair rather than through `/proc`, so the reading is the same on every POSIX platform.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { RotatingFileSink } from "../../src/logger/rotating-file";
import { restoreTerminalStderr, setStderrRedirectTarget, suppressTerminalStderr } from "../../src/stderr-guard";

const [scenario = "", workdir = ""] = process.argv.slice(2);
const logs = path.join(workdir, "logs");
const away = path.join(workdir, "away");
fs.mkdirSync(logs, { recursive: true });
fs.mkdirSync(away, { recursive: true });

/** A sibling process puts a FIFO nobody reads at `name`, moving any file there aside first. */
function fifoAt(name: string): string {
	execFileSync("/bin/sh", [
		"-c",
		'[ -e "$1" ] && mv -- "$1" "$2"; mkfifo -- "$1"',
		"sh",
		name,
		path.join(away, path.basename(name)),
	]);
	return name;
}

/** A sibling process puts an empty regular file at `name`, moving any file there aside first. */
function fileAt(name: string): string {
	execFileSync("/bin/sh", [
		"-c",
		'[ -e "$1" ] && mv -- "$1" "$2"; : > "$1"',
		"sh",
		name,
		path.join(away, `${path.basename(name)}.moved`),
	]);
	return name;
}

/** Where fd 2 points, as the device and inode it is open on. */
function fd2(): string {
	const seen = fs.fstatSync(2);
	return `${seen.dev}:${seen.ino}`;
}

/** Whether `name` is the file fd 2 is open on right now. */
function fd2Is(name: string): boolean {
	try {
		const named = fs.statSync(name);
		return `${named.dev}:${named.ino}` === fd2();
	} catch {
		return false;
	}
}

function report(result: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (scenario === "control") {
	// The instrument, shown answering. Both entry points take a REGULAR file and fd 2 follows
	// each of them, inside the caller's bound. A scenario below that comes back killed is
	// therefore an open that did not return.
	const first = fileAt(path.join(logs, "first.log"));
	const second = fileAt(path.join(logs, "second.log"));
	const suppressed = suppressTerminalStderr({ force: true, redirectPath: first });
	const onFirst = fd2Is(first);
	setStderrRedirectTarget(second);
	const onSecond = fd2Is(second);
	restoreTerminalStderr();
	report({ suppressed, onFirst, onSecond });
} else if (scenario === "suppress-fifo") {
	// `suppressTerminalStderr`'s own open, reachable from TUI start with no sink anywhere near
	// it: its redirect path is one the sink last reported, or today's derived log name.
	const fifo = fifoAt(path.join(logs, "first.log"));
	const suppressed = suppressTerminalStderr({ force: true, redirectPath: fifo });
	// The documented answer to an open that did not succeed: /dev/null, never the pipe.
	const onFifo = fd2Is(fifo);
	restoreTerminalStderr();
	report({ suppressed, onFifo });
} else if (scenario === "retarget-fifo") {
	// `setStderrRedirectTarget`'s open, the one the sink's rotation callback makes.
	const first = fileAt(path.join(logs, "first.log"));
	const suppressed = suppressTerminalStderr({ force: true, redirectPath: first });
	const fifo = fifoAt(path.join(logs, "second.log"));
	setStderrRedirectTarget(fifo);
	const onFirst = fd2Is(first);
	const onFifo = fd2Is(fifo);
	restoreTerminalStderr();
	report({ suppressed, onFirst, onFifo });
} else if (scenario === "suppress-fifo-reader" || scenario === "retarget-fifo-reader") {
	// The same two opens with a reader attached, where a nonblocking append open SUCCEEDS: only
	// the descriptor's type keeps fd 2 — and every child that inherits it — out of the pipe.
	const first = fileAt(path.join(logs, "first.log"));
	const fifo = fifoAt(path.join(logs, "second.log"));
	const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	const suppressed =
		scenario === "suppress-fifo-reader"
			? suppressTerminalStderr({ force: true, redirectPath: fifo })
			: suppressTerminalStderr({ force: true, redirectPath: first });
	if (scenario === "retarget-fifo-reader") setStderrRedirectTarget(fifo);
	const onFifo = fd2Is(fifo);
	restoreTerminalStderr();
	fs.closeSync(reader);
	report({ suppressed, onFifo });
} else if (scenario === "rotate-window" || scenario === "rotate-window-reader") {
	// THE SECOND WINDOW, through the live rotation callback. `RotatingFileSink.#openFd`
	// validates the descriptor IT opened and then hands the PATHNAME to `onRotate`, which
	// `logger.ts` wires to `setStderrRedirectTarget`; that callback opens the name AGAIN, so the
	// sink's check cannot cover it by construction. `onRotate` is a plain option on the sink, so
	// no module binding has to be replaced: the callback here re-points the name — a sibling
	// doing it, as everywhere in this file — and then calls the real guard function on the real
	// pathname at the real moment.
	const first = fileAt(path.join(logs, "first.log"));
	const suppressed = suppressTerminalStderr({ force: true, redirectPath: first });
	const onFirst = fd2Is(first);
	let reader: number | undefined;
	let rotations = 0;
	const sink = new RotatingFileSink({
		directory: logs,
		filenamePrefix: "omp",
		filenameSuffix: "2",
		maxBytes: 1_000_000,
		maxFiles: 5,
		onRotate: filePath => {
			rotations += 1;
			if (rotations !== 1) return;
			fifoAt(filePath);
			// With a reader attached the callback's own open SUCCEEDS, which is the arm that
			// shows fd 2 landing in the pipe rather than the process stopping.
			if (scenario === "rotate-window-reader") {
				reader = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
			}
			setStderrRedirectTarget(filePath);
		},
	});
	let wrote = "";
	let threw = "";
	try {
		wrote = sink.write("a record whose first open rotates", true);
	} catch (err) {
		threw = (err as Error).message;
	}
	const active = sink.activePath ?? "";
	const onFifo = fd2Is(active);
	const onFirstAfter = fd2Is(first);
	process.stderr.write("a line fd 2 must not send into the pipe\n");
	let piped = "";
	if (reader !== undefined) {
		const buf = Buffer.allocUnsafe(4096);
		try {
			piped = buf.subarray(0, fs.readSync(reader, buf, 0, buf.length, null)).toString("utf8");
		} catch {
			// EAGAIN: the pipe holds nothing, which is the answer this scenario is asking for.
		}
		fs.closeSync(reader);
	}
	restoreTerminalStderr();
	report({ suppressed, onFirst, rotations, wrote, threw, onFifo, onFirstAfter, piped });
} else {
	process.stderr.write(`unknown scenario: ${scenario}\n`);
	process.exit(2);
}
