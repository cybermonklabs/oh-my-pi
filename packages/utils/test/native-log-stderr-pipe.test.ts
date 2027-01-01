/**
 * After omp's logger closed the native log, the addon writes native records to stderr, and a
 * stderr nobody reads must not hold the native call that logs. A record the log file refuses goes
 * to stderr through the same path, so it holds neither the logger's flush nor the process's exit.
 * An exit gives stderr at most 500 ms in all, and a line stderr never took whole makes the exit
 * non-zero and is counted, in lines and bytes, in the log file.
 *
 * Each test runs a child with its stderr on a FIFO that this test filled to the brim and reads
 * only later: a write that waits for room would wait until then. fontdb logs once per file the
 * child's `FONTCONFIG_FILE` names (`fixtures/native-log-env.ts`).
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childEnvironment, FONTDB_TARGET, FONTDB_WARNING } from "./fixtures/native-log-env";

const CHILD = path.join(import.meta.dir, "fixtures", "native-log-stderr-pipe-child.ts");
const NO_LOGGER_CHILD = path.join(import.meta.dir, "fixtures", "native-log-no-logger-child.ts");
const CONTROL_MESSAGE = "native-log-stderr-pipe control record";
const AFTER_CLOSE_PREFIX = `omp: native log record logged after the log closed: warn ${FONTDB_TARGET}: ${FONTDB_WARNING}`;
const REFUSED_PREFIX = `omp: native log record the log file could not take: warn ${FONTDB_TARGET}: ${FONTDB_WARNING}`;
const DROPPED = /^omp: (\d+) native log line\(s\) logged here were dropped: stderr was not taking them/;
/** `STDERR_CAPACITY` in crates/natives/src/native_log/stderr.rs. */
const STDERR_CAPACITY = 256;
/** `EXIT_WAIT` in crates/natives/src/native_log.rs. */
const EXIT_WAIT_MS = 500;
/** How long a native call may take while stderr is full; it takes milliseconds when nothing holds it. */
const CALL_BOUND_MS = 3000;

const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

// Real time on purpose: these rows measure whether a real child process is held by a real full
// pipe, so each wait below is a deadline that ends as soon as the awaited event comes.
const TIMEOUT = Symbol("timeout");

/** Reads `stream` line by line; each call waits at most `timeoutMs` for the next line. */
function lineReader(stream: ReadableStream<Uint8Array>): (timeoutMs: number) => Promise<string | undefined> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let pending: ReturnType<typeof reader.read> | undefined;
	return async timeoutMs => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				return line;
			}
			const left = deadline - Date.now();
			if (left <= 0) return undefined;
			pending ??= reader.read();
			const next = await Promise.race([pending, Bun.sleep(left).then((): typeof TIMEOUT => TIMEOUT)]);
			if (next === TIMEOUT) return undefined;
			pending = undefined;
			if (next.done) return undefined;
			buffer += decoder.decode(next.value, { stream: true });
		}
	};
}

/** A FIFO filled to the brim, its non-blocking read end, and a blocking write end for the child. */
interface FullPipe {
	reader: number;
	childEnd: number;
	/** Reads what the pipe holds now, past the filler, into `text`. */
	drain(): void;
	text: string;
}

function fullPipe(root: string): FullPipe {
	const fifo = path.join(root, "stderr.fifo");
	expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
	const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	const filler = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
	// The child's end blocks, as an inherited stderr does.
	const childEnd = fs.openSync(fifo, fs.constants.O_WRONLY);
	let filled = 0;
	const chunk = Buffer.alloc(4096, "X");
	for (;;) {
		try {
			filled += fs.writeSync(filler, chunk);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
			break;
		}
	}
	fs.closeSync(filler);
	let seen = 0;
	const readBuffer = Buffer.alloc(65536);
	const pipe: FullPipe = {
		reader,
		childEnd,
		text: "",
		drain() {
			for (;;) {
				let read: number;
				try {
					read = fs.readSync(reader, readBuffer);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EAGAIN") return;
					throw error;
				}
				if (read === 0) return;
				const skip = Math.max(0, Math.min(read, filled - seen));
				seen += read;
				pipe.text += readBuffer.subarray(skip, read).toString("utf8");
			}
		},
	};
	return pipe;
}

interface LossLine {
	message?: string;
	nativeStderrLostLines?: number;
	nativeStderrLostBytes?: number;
}

interface PipeRun {
	ready: boolean;
	/** The call returned while stderr was still full. */
	returnedWhileFull: boolean;
	/** The process exited while stderr was still full (the `-exit` modes only). */
	exitedWhileFull: boolean;
	resolved: boolean;
	exitCode: number | null;
	stderr: string[];
	inLogFile: number;
	control: boolean;
	/** The records in the log file that count lines stderr never took. */
	losses: LossLine[];
}

async function runChild(mode: string, faces = 1): Promise<PipeRun> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-log-pipe-"));
	scratch.push(root);
	const logDir = path.join(root, "logs");
	fs.mkdirSync(logDir, { recursive: true });
	const pipe = fullPipe(root);
	const child = Bun.spawn([process.execPath, CHILD, mode, logDir], {
		cwd: path.join(import.meta.dir, ".."),
		env: childEnvironment(root, faces),
		stdin: "pipe",
		stdout: "pipe",
		stderr: pipe.childEnd,
	});
	fs.closeSync(pipe.childEnd);
	try {
		const nextLine = lineReader(child.stdout);
		const ready = (await nextLine(15_000)) === "ready";
		const result = await nextLine(CALL_BOUND_MS);
		const exitedWhileFull =
			mode.endsWith("-exit") &&
			(await Promise.race([child.exited.then(() => true), Bun.sleep(CALL_BOUND_MS).then(() => false)]));
		// Now read stderr, as long as the lines this row looks for keep coming.
		const deadline = Date.now() + 10_000;
		const done = (): boolean => {
			const lines = pipe.text.split("\n");
			const warnings = lines.filter(
				line => line.startsWith(AFTER_CLOSE_PREFIX) || line.startsWith(REFUSED_PREFIX),
			).length;
			const dropped = lines.reduce((sum, line) => sum + Number(DROPPED.exec(line)?.[1] ?? 0), 0);
			return mode === "open" || mode.endsWith("-exit") || warnings + dropped >= faces;
		};
		// The FIFO's read end is non-blocking, so it is read until the lines arrive or the deadline.
		do {
			pipe.drain();
			if (done()) break;
			await Bun.sleep(20);
		} while (Date.now() < deadline);
		const late = result ?? (await nextLine(CALL_BOUND_MS));
		if (!mode.endsWith("-exit")) {
			child.stdin.write("go\n");
			child.stdin.end();
		}
		const exitCode = await Promise.race([child.exited, Bun.sleep(10_000).then(() => null)]);
		pipe.drain();
		let logText = "";
		for (const name of fs.readdirSync(logDir)) {
			const file = path.join(logDir, name);
			// The refused modes' directory where their log file would be.
			if (fs.statSync(file).isFile()) logText += fs.readFileSync(file, "utf8");
		}
		const losses: LossLine[] = [];
		for (const text of logText.split("\n")) {
			if (!text.includes("nativeStderrLostLines")) continue;
			try {
				losses.push(JSON.parse(text));
			} catch {
				losses.push({ message: text });
			}
		}
		let resolved = false;
		try {
			resolved = JSON.parse(late ?? "{}").resolved === true;
		} catch {
			// No report: the call never returned.
		}
		return {
			ready,
			returnedWhileFull: result !== undefined,
			exitedWhileFull,
			resolved,
			exitCode,
			stderr: pipe.text.split("\n").filter(line => line.length > 0),
			inLogFile: logText.split(FONTDB_WARNING).length - 1,
			control: logText.includes(CONTROL_MESSAGE),
			losses,
		};
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		fs.closeSync(pipe.reader);
	}
}

const afterClose = (run: PipeRun): number => run.stderr.filter(line => line.startsWith(AFTER_CLOSE_PREFIX)).length;
const refusedLines = (run: PipeRun): number => run.stderr.filter(line => line.startsWith(REFUSED_PREFIX)).length;

describe.skipIf(process.platform !== "linux")("native records after the log closed, with stderr full", () => {
	test("control: with the log open, the record goes to the log file and a full stderr holds nothing", async () => {
		const run = await runChild("open");
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			resolved: run.resolved,
			exitCode: run.exitCode,
			control: run.control,
			inLogFile: run.inLogFile,
			afterClose: afterClose(run),
			losses: run.losses.length,
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			resolved: true,
			exitCode: 0,
			control: true,
			inLogFile: 1,
			afterClose: 0,
			losses: 0,
		});
	});

	test("a record logged after the log closed does not hold the native call, and reaches stderr once it is read", async () => {
		const run = await runChild("closed");
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			resolved: run.resolved,
			exitCode: run.exitCode,
			control: run.control,
			inLogFile: run.inLogFile,
			afterClose: afterClose(run),
			losses: run.losses.length,
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			resolved: true,
			exitCode: 0,
			control: true,
			inLogFile: 0,
			afterClose: 1,
			losses: 0,
		});
	});

	test("a process whose stderr stays full exits within the bound, exits 1, and logs the line and bytes stderr never took", async () => {
		const run = await runChild("closed-exit");
		const loss = run.losses[0] ?? {};
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			exitedWhileFull: run.exitedWhileFull,
			exitCode: run.exitCode,
			control: run.control,
			losses: run.losses.length,
			lostLines: loss.nativeStderrLostLines,
			// The line `omp: native log record logged after the log closed: warn fontdb: ...`, whole.
			lostBytesCoverTheLine: (loss.nativeStderrLostBytes ?? 0) > Buffer.byteLength(AFTER_CLOSE_PREFIX),
			onStderr: run.stderr.length,
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			exitedWhileFull: true,
			exitCode: 1,
			control: true,
			losses: 1,
			lostLines: 1,
			lostBytesCoverTheLine: true,
			onStderr: 0,
		});
	});

	test("a hard exit (exitProcess(0), which skips the exit event) whose stderr stays full exits within the bound and exits 1", async () => {
		const run = await runChild("closed-hard-exit");
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			exitedWhileFull: run.exitedWhileFull,
			exitCode: run.exitCode,
			control: run.control,
			lostLines: run.losses[0]?.nativeStderrLostLines,
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			exitedWhileFull: true,
			exitCode: 1,
			control: true,
			lostLines: 1,
		});
	});

	test("lines the full stderr queue cannot take are counted, the count is written once stderr is read, and the exit is 1", async () => {
		const faces = 3 * STDERR_CAPACITY;
		const run = await runChild("closed-flood", faces);
		const warnings = afterClose(run);
		const counts = run.stderr.map(line => Number(DROPPED.exec(line)?.[1] ?? 0)).filter(count => count > 0);
		const dropped = counts.reduce((sum, count) => sum + count, 0);
		const firstCount = run.stderr.findIndex(line => DROPPED.test(line));
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			resolved: run.resolved,
			// The dropped lines never reached stderr: output was lost, though a count says how much.
			exitCode: run.exitCode,
			control: run.control,
			// Every file logged once: each line is on stderr or in a count.
			accountedFor: warnings + dropped,
			overflowed: dropped > 0 && warnings > 0,
			// The lines dropped were logged after a full queue's worth that was kept.
			keptBeforeFirstCount:
				firstCount >= STDERR_CAPACITY &&
				run.stderr.slice(0, firstCount).every(line => line.startsWith(AFTER_CLOSE_PREFIX)),
			lostLines: run.losses[0]?.nativeStderrLostLines,
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			resolved: true,
			exitCode: 1,
			control: true,
			accountedFor: faces,
			overflowed: true,
			keptBeforeFirstCount: true,
			lostLines: dropped,
		});
	});

	test("a record the log file refuses holds neither the logger's flush nor the process, and reaches stderr once it is read", async () => {
		const run = await runChild("refused");
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			resolved: run.resolved,
			exitCode: run.exitCode,
			control: run.control,
			inLogFile: run.inLogFile,
			refusedOnStderr: refusedLines(run),
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			resolved: true,
			exitCode: 0,
			control: true,
			inLogFile: 0,
			refusedOnStderr: 1,
		});
	});

	test("with the log file refusing and stderr full, the process exits within the bound and exits 1", async () => {
		const run = await runChild("refused-exit");
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			exitedWhileFull: run.exitedWhileFull,
			exitCode: run.exitCode,
			control: run.control,
			// Stderr took nothing within the exit's bound, so the line and its count are lost, and
			// the log file refuses the loss record: the exit status is what says so.
			onStderr: run.stderr.length,
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			exitedWhileFull: true,
			exitCode: 1,
			control: true,
			onStderr: 0,
		});
	});

	test("a process with no logger whose stderr stays full waits 500 ms in all at exit, not once per exit path, and exits 1", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-log-pipe-"));
		scratch.push(root);
		const pipe = fullPipe(root);
		const child = Bun.spawn([process.execPath, NO_LOGGER_CHILD, "natives-only-full-stderr", root], {
			cwd: path.join(import.meta.dir, ".."),
			env: childEnvironment(root, 1),
			stdin: "ignore",
			stdout: "pipe",
			stderr: pipe.childEnd,
		});
		fs.closeSync(pipe.childEnd);
		try {
			const nextLine = lineReader(child.stdout);
			// The report is the child's last write before `process.exit`.
			const report = await nextLine(15_000);
			const exitStarted = Date.now();
			const exitCode = await Promise.race([child.exited, Bun.sleep(10_000).then(() => null)]);
			const exitMs = Date.now() - exitStarted;
			let resolved = false;
			try {
				resolved = JSON.parse(report ?? "{}").resolved === true;
			} catch {
				// No report: the call never returned.
			}
			expect({
				resolved,
				exitCode,
				// The exit waited for stderr (the record was queued and stderr took nothing) ...
				waitedForStderr: exitMs >= EXIT_WAIT_MS - 100,
				// ... once: the JS exit listener and the C exit hook share one deadline.
				withinOneWait: exitMs < EXIT_WAIT_MS + 350,
			}).toEqual({ resolved: true, exitCode: 1, waitedForStderr: true, withinOneWait: true });
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
			fs.closeSync(pipe.reader);
		}
	});
});
