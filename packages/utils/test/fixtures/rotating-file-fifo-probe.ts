/**
 * Child-process probe for the sink's opens, and `appendLogRecord`'s, run where the pathname
 * being opened holds a FIFO.
 *
 * IT MUST BE A CHILD. Every open here is synchronous, so a blocking one stops the whole process: a
 * test runner's per-case timeout cannot fire, because nothing of the runner gets to run. The
 * caller ({@link ../logger-rotating-file-fifo.test.ts}) bounds this process from outside, and a
 * scenario that blocks comes back killed instead of hanging the file.
 *
 * Each scenario prints one JSON line on stdout and exits 0. The re-pointing is done by a separate
 * `sh`, as a same-user sibling would do it; the read descriptors of `with-reader` and
 * `closing-with-reader` are opened here instead, because the kernel counts readers and not
 * processes, and a sibling's reader cannot be waited for without a rendezvous of its own.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RotatingFileSink } from "../../src/logger/rotating-file";

const [scenario = "", workdir = ""] = process.argv.slice(2);
const logs = path.join(workdir, "logs");
const away = path.join(workdir, "away");
fs.mkdirSync(logs, { recursive: true });
fs.mkdirSync(away, { recursive: true });

/** A sibling process moves the name's file aside and puts a FIFO under the name. */
function repointToFifo(name: string, moved: string): void {
	execFileSync("/bin/sh", ["-c", 'mv -- "$1" "$2" && mkfifo -- "$1"', "sh", name, moved]);
}

/** A sibling process moves the name's file aside and puts a regular file under the name. */
function repointToFile(name: string, moved: string, body: string): void {
	execFileSync("/bin/sh", ["-c", 'mv -- "$1" "$2" && printf %s "$3" > "$1"', "sh", name, moved, body]);
}

/** What one `write` did: its answer, or the error it threw. */
function attempt(run: () => string): { wrote?: string; threw?: string } {
	try {
		return { wrote: run() };
	} catch (err) {
		return { threw: `${(err as NodeJS.ErrnoException).code ?? ""}:${(err as Error).message}` };
	}
}

function sinkIn(onRotate?: (filePath: string) => void): RotatingFileSink {
	return new RotatingFileSink({
		directory: logs,
		filenamePrefix: "omp",
		filenameSuffix: "1",
		maxBytes: 1_000_000,
		maxFiles: 5,
		onRotate,
	});
}

/** The day every write of a rotation scenario is filed under, so no run crosses midnight. */
const DAY = "2000-01-01";

/**
 * A sink whose first record already passes `maxBytes`, so its second write rotates, and whose
 * rotation writes the records that tie the two parts together. `onRotate` sees the second open
 * — the new part's — after the part being left is closed and BEFORE `appendLogRecord` opens
 * that part again by name for the closing record, so a sibling re-pointing there is exact
 * rather than raced.
 */
function rotatingSinkIn(onRotate: (filePath: string, opens: number) => void): RotatingFileSink {
	let opens = 0;
	return new RotatingFileSink({
		directory: logs,
		filenamePrefix: "omp",
		filenameSuffix: "1",
		maxBytes: 16,
		maxFiles: 5,
		onRotate: filePath => {
			opens += 1;
			onRotate(filePath, opens);
		},
		continuationRecord: c => `${c.kind} ${c.previous} ${c.next}`,
	});
}

function report(result: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (scenario === "control") {
	// The instrument, shown answering: a replacement that is a REGULAR file is reopened and
	// written, and this process comes back inside the caller's bound. A scenario below that comes
	// back killed is therefore the sink blocking, not the harness being unable to finish.
	const sink = sinkIn();
	const first = sink.write("first", true);
	const active = sink.activePath ?? "";
	repointToFile(active, path.join(away, "first.log"), `another-writers-whole-line${os.EOL}`);
	const second = attempt(() => sink.write("second", true));
	report({ first, second, active: fs.statSync(active).isFile(), text: fs.readFileSync(active, "utf8") });
} else if (scenario === "no-reader") {
	// `#openFd`'s reopen on a FIFO nothing reads. The append descriptor still holds the file the
	// sibling moved away, so the first flush attempt lands there, finds the name holds another
	// file, and reopens on the name — which is the FIFO.
	const sink = sinkIn();
	const first = sink.write("first", true);
	const active = sink.activePath ?? "";
	repointToFifo(active, path.join(away, "first.log"));
	const second = attempt(() => sink.write("second", true));
	report({ first, second });
} else if (scenario === "with-reader") {
	// The same reopen with a reader attached, where a nonblocking open SUCCEEDS. Without a check
	// on the descriptor, every record of this process goes into the pipe and the sink answers
	// `"written"` for them, because the name and the descriptor are the same FIFO inode.
	const sink = sinkIn();
	const first = sink.write("first", true);
	const active = sink.activePath ?? "";
	repointToFifo(active, path.join(away, "first.log"));
	const reader = fs.openSync(active, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	const second = attempt(() => sink.write("second", true));
	const third = attempt(() => sink.write("third", true));
	const buf = Buffer.allocUnsafe(4096);
	let piped = "";
	try {
		piped = buf.subarray(0, fs.readSync(reader, buf, 0, buf.length, null)).toString("utf8");
	} catch {
		// EAGAIN: the pipe holds nothing, which is the answer this scenario is asking for.
	}
	fs.closeSync(reader);
	report({ first, second, third, piped });
} else if (scenario === "mark-swap") {
	// `#markFromFileEnd`'s reader open, in the window its own doc names: "the name can also be
	// re-pointed between that open and this one". `onRotate` runs inside `#openFd`, after the
	// append open and before the mark is read, so a sibling re-pointing there is exact rather
	// than raced.
	const swapped = path.join(away, "swapped.log");
	let opens = 0;
	const sink = sinkIn(filePath => {
		opens += 1;
		if (opens === 2) repointToFifo(filePath, swapped);
	});
	const first = sink.write("first", true);
	const active = sink.activePath ?? "";
	// A sibling puts another writer's whole line under the name, so the next flush finds the
	// descriptor is not the name's file and takes the reopen path.
	repointToFile(active, path.join(away, "first.log"), "another-writers-whole-line\n");
	const second = attempt(() => sink.write("second", true));
	report({ first, second, opens, swappedText: fs.readFileSync(swapped, "utf8") });
} else if (scenario === "closing-control") {
	// The instrument for the other `closing-*` scenarios, shown reaching `appendLogRecord`: the
	// finished part is replaced with a REGULAR file at the second open, and the closing record
	// lands in that replacement. So the re-pointing happens before the closing record's open,
	// and a `closing-*` scenario that comes back killed is that open blocking.
	let finished = "";
	let opens = 0;
	const sink = rotatingSinkIn((_filePath, n) => {
		opens = n;
		if (n === 2) repointToFile(finished, path.join(away, "finished.log"), `another-writers-whole-line${os.EOL}`);
	});
	const first = sink.write("first-record-past-the-limit", true, DAY);
	finished = sink.activePath ?? "";
	const second = attempt(() => sink.write("second", true, DAY));
	const next = sink.activePath ?? "";
	report({
		first,
		second,
		opens,
		rotated: next !== finished,
		replacementText: fs.readFileSync(finished, "utf8"),
		nextText: fs.readFileSync(next, "utf8"),
	});
} else if (scenario === "closing-no-reader") {
	// `appendLogRecord`'s open of the finished part, where a sibling put a FIFO nothing reads
	// under that part's name. The open runs inside the write that rotates, so a blocking one
	// stops the process inside a log call.
	let finished = "";
	let opens = 0;
	const sink = rotatingSinkIn((_filePath, n) => {
		opens = n;
		if (n === 2) repointToFifo(finished, path.join(away, "finished.log"));
	});
	const first = sink.write("first-record-past-the-limit", true, DAY);
	finished = sink.activePath ?? "";
	const second = attempt(() => sink.write("second", true, DAY));
	const next = sink.activePath ?? "";
	report({
		first,
		second,
		opens,
		rotated: next !== finished,
		finishedIsFifo: fs.lstatSync(finished).isFIFO(),
		nextText: fs.readFileSync(next, "utf8"),
	});
} else if (scenario === "closing-with-reader") {
	// The same open with a reader attached, where a nonblocking open SUCCEEDS. Without a check
	// on the descriptor, the closing record goes into the pipe. The reader is opened in this
	// process at the moment the FIFO appears, for the reason the header gives.
	let finished = "";
	let opens = 0;
	let reader: number | undefined;
	const sink = rotatingSinkIn((_filePath, n) => {
		opens = n;
		if (n !== 2) return;
		repointToFifo(finished, path.join(away, "finished.log"));
		reader = fs.openSync(finished, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	});
	const first = sink.write("first-record-past-the-limit", true, DAY);
	finished = sink.activePath ?? "";
	const second = attempt(() => sink.write("second", true, DAY));
	const next = sink.activePath ?? "";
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
	report({
		first,
		second,
		opens,
		rotated: next !== finished,
		readerOpened: reader !== undefined,
		piped,
		nextText: fs.readFileSync(next, "utf8"),
	});
} else {
	process.stderr.write(`unknown scenario: ${scenario}\n`);
	process.exit(2);
}
