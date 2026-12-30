/**
 * After omp's logger closed the native log, the addon writes native records to stderr, and a
 * stderr nobody reads must not hold the native call that logs.
 *
 * Each test runs `fixtures/native-log-stderr-pipe-child.ts` with its stderr on a FIFO that this
 * test filled to the brim and reads only later: a write that waits for room would wait until then.
 * The child then makes html-to-markdown-rs log one `tracing::warn!` per conversion.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CHILD = path.join(import.meta.dir, "fixtures", "native-log-stderr-pipe-child.ts");
const CONTROL_MESSAGE = "native-log-stderr-pipe control record";
const WARNING = "custom element tags detected; ";
const AFTER_CLOSE_PREFIX = `omp: native log record logged after the log closed: warn html_to_markdown::convert: ${WARNING}`;
const DROPPED = /^omp: (\d+) native log line\(s\) logged here were dropped: stderr was not taking them/;
/** `STDERR_CAPACITY` in crates/pi-natives/src/native_log/stderr.rs. */
const STDERR_CAPACITY = 256;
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
	let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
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
			const next = await Promise.race([pending, Bun.sleep(left).then(() => TIMEOUT)]);
			if (next === TIMEOUT) return undefined;
			pending = undefined;
			if (next.done) return undefined;
			buffer += decoder.decode(next.value, { stream: true });
		}
	};
}

interface PipeRun {
	ready: boolean;
	/** The conversions returned while stderr was still full. */
	returnedWhileFull: boolean;
	/** The process exited while stderr was still full (`closed-exit` only). */
	exitedWhileFull: boolean;
	converted: number;
	exitCode: number | null;
	stderr: string[];
	inLogFile: number;
	control: boolean;
}

async function runChild(mode: string, conversions = 1): Promise<PipeRun> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-log-pipe-"));
	scratch.push(root);
	const home = path.join(root, "home");
	const logDir = path.join(root, "logs");
	for (const dir of [home, logDir]) fs.mkdirSync(dir, { recursive: true });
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
	let stderrText = "";
	const readBuffer = Buffer.alloc(65536);
	const drain = (): void => {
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
			stderrText += readBuffer.subarray(skip, read).toString("utf8");
		}
	};

	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "OMP_LOG_LEVEL") env[key] = value;
	}
	Object.assign(env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") });
	const child = Bun.spawn([process.execPath, CHILD, mode, logDir, String(conversions)], {
		cwd: path.join(import.meta.dir, ".."),
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: childEnd,
	});
	fs.closeSync(childEnd);
	try {
		const nextLine = lineReader(child.stdout);
		const ready = (await nextLine(15_000)) === "ready";
		const result = await nextLine(CALL_BOUND_MS);
		const exitedWhileFull =
			mode === "closed-exit" &&
			(await Promise.race([child.exited.then(() => true), Bun.sleep(CALL_BOUND_MS).then(() => false)]));
		// Now read stderr, as long as the lines this row looks for keep coming.
		const deadline = Date.now() + 10_000;
		const done = (): boolean => {
			const lines = stderrText.split("\n");
			const warnings = lines.filter(line => line.startsWith(AFTER_CLOSE_PREFIX)).length;
			const dropped = lines.reduce((sum, line) => sum + Number(DROPPED.exec(line)?.[1] ?? 0), 0);
			return mode === "open" || mode === "closed-exit" || warnings + dropped >= conversions;
		};
		// The FIFO's read end is non-blocking, so it is read until the lines arrive or the deadline.
		do {
			drain();
			if (done()) break;
			await Bun.sleep(20);
		} while (Date.now() < deadline);
		const late = result ?? (await nextLine(CALL_BOUND_MS));
		child.stdin.write("go\n");
		child.stdin.end();
		const exitCode = await Promise.race([child.exited, Bun.sleep(10_000).then(() => null)]);
		drain();
		let logText = "";
		for (const name of fs.readdirSync(logDir)) logText += fs.readFileSync(path.join(logDir, name), "utf8");
		let converted = 0;
		try {
			converted = JSON.parse(late ?? "{}").converted ?? 0;
		} catch {
			// No report: the conversions never returned.
		}
		return {
			ready,
			returnedWhileFull: result !== undefined,
			exitedWhileFull,
			converted,
			exitCode,
			stderr: stderrText.split("\n").filter(line => line.length > 0),
			inLogFile: logText.split(WARNING).length - 1,
			control: logText.includes(CONTROL_MESSAGE),
		};
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		fs.closeSync(reader);
	}
}

const afterClose = (run: PipeRun): number => run.stderr.filter(line => line.startsWith(AFTER_CLOSE_PREFIX)).length;

describe.skipIf(process.platform !== "linux")("native records after the log closed, with stderr full", () => {
	test("control: with the log open, the record goes to the log file and a full stderr holds nothing", async () => {
		const run = await runChild("open");
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			converted: run.converted,
			exitCode: run.exitCode,
			control: run.control,
			inLogFile: run.inLogFile,
			afterClose: afterClose(run),
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			converted: 1,
			exitCode: 0,
			control: true,
			inLogFile: 1,
			afterClose: 0,
		});
	});

	test("a record logged after the log closed does not hold the native call, and reaches stderr once it is read", async () => {
		const run = await runChild("closed");
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			converted: run.converted,
			exitCode: run.exitCode,
			control: run.control,
			inLogFile: run.inLogFile,
			afterClose: afterClose(run),
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			converted: 1,
			exitCode: 0,
			control: true,
			inLogFile: 0,
			afterClose: 1,
		});
	});

	test("a process whose stderr stays full exits within the bound", async () => {
		const run = await runChild("closed-exit");
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			exitedWhileFull: run.exitedWhileFull,
			exitCode: run.exitCode,
		}).toEqual({ ready: true, returnedWhileFull: true, exitedWhileFull: true, exitCode: 0 });
	});

	test("lines the full stderr queue cannot take are counted, and the count is written once stderr is read", async () => {
		const conversions = 3 * STDERR_CAPACITY;
		const run = await runChild("closed-flood", conversions);
		const warnings = afterClose(run);
		const counts = run.stderr.map(line => Number(DROPPED.exec(line)?.[1] ?? 0)).filter(count => count > 0);
		const dropped = counts.reduce((sum, count) => sum + count, 0);
		const firstCount = run.stderr.findIndex(line => DROPPED.test(line));
		expect({
			ready: run.ready,
			returnedWhileFull: run.returnedWhileFull,
			converted: run.converted,
			exitCode: run.exitCode,
			// Every conversion logged once: each line is on stderr or in a count.
			accountedFor: warnings + dropped,
			overflowed: dropped > 0 && warnings > 0,
			// The lines dropped were logged after a full queue's worth that was kept.
			keptBeforeFirstCount:
				firstCount >= STDERR_CAPACITY &&
				run.stderr.slice(0, firstCount).every(line => line.startsWith(AFTER_CLOSE_PREFIX)),
		}).toEqual({
			ready: true,
			returnedWhileFull: true,
			converted: conversions,
			exitCode: 0,
			accountedFor: conversions,
			overflowed: true,
			keptBeforeFirstCount: true,
		});
	});
});
