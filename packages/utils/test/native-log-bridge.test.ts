/**
 * Rust `log` records of the native addon land in omp's log file.
 *
 * Each test runs `fixtures/native-log-child.ts` in a process of its own (its own HOME, log
 * directory and environment), makes fontdb log through the addon (`fixtures/native-log-env.ts`),
 * and reads the child's log file back. The child also logs one TS record first: the same-run
 * control that the file read here is the file a `logger.warn` writes.
 *
 * No row here reaches a `tracing` call site: none that omp's JavaScript can reach on demand is
 * linked into the addon. The forwarder's `tracing` side has a unit test in
 * crates/natives/src/native_log.rs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childEnvironment, FONTDB_TARGET, isFontWarningText } from "./fixtures/native-log-env";

const CHILD = path.join(import.meta.dir, "fixtures", "native-log-child.ts");
/** `QUEUE_CAPACITY` in crates/natives/src/native_log.rs. */
const NATIVE_QUEUE_CAPACITY = 1024;
const CONTROL_MESSAGE = "native-log-bridge control record";
const FILTERED_MESSAGE = "native-log-bridge record below the file's level";
const ERROR_MESSAGE = "native-log-bridge error control record";
const COUNT_TARGET = "pi_natives::native_log";

interface LogLine {
	level?: string;
	message?: string;
	source?: string;
	target?: string;
	nativeLogDropped?: number;
}

interface ChildRun {
	exitCode: number;
	report: Record<string, unknown>;
	lines: LogLine[];
	stderr: string;
}

const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

async function runChild(mode: string, faces: number, extraEnv: Record<string, string> = {}): Promise<ChildRun> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-log-"));
	scratch.push(root);
	const logDir = path.join(root, "logs");
	fs.mkdirSync(logDir, { recursive: true });
	const child = Bun.spawn([process.execPath, CHILD, mode, logDir], {
		cwd: path.join(import.meta.dir, ".."),
		env: childEnvironment(root, faces, extraEnv),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	let report: Record<string, unknown> = { stdout };
	try {
		report = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
	} catch {
		// Kept as the raw stdout above, which the assertions then show.
	}
	const lines: LogLine[] = [];
	for (const file of fs.readdirSync(logDir)) {
		// A row that breaks the log file puts a directory where the file goes.
		if (!fs.statSync(path.join(logDir, file)).isFile()) continue;
		for (const text of fs.readFileSync(path.join(logDir, file), "utf8").split("\n")) {
			if (!text.trim()) continue;
			try {
				lines.push(JSON.parse(text));
			} catch {
				lines.push({ message: text });
			}
		}
	}
	return { exitCode, report, lines, stderr };
}

const isFontWarning = (line: LogLine): boolean =>
	line.target === FONTDB_TARGET && line.source === "native" && isFontWarningText(line.message);

/** Lines of `stderr` that carry a fontdb warning after `prefix`. */
function stderrFontWarnings(stderr: string, prefix: string): number {
	const start = `${prefix} warn ${FONTDB_TARGET}: `;
	return stderr.split("\n").filter(line => line.startsWith(start) && isFontWarningText(line.slice(start.length)))
		.length;
}

const hasControl = (run: ChildRun): boolean => run.lines.some(line => line.message === CONTROL_MESSAGE);

describe.skipIf(process.platform !== "linux")("native log records in omp's log file", () => {
	test("fontdb's log::warn! lands as a warn record", async () => {
		const run = await runChild("font-warn", 1);
		expect({
			exitCode: run.exitCode,
			resolved: run.report.resolved,
			control: hasControl(run),
			inLogFile: run.lines
				.filter(line => line.target === FONTDB_TARGET)
				.map(line => ({ level: line.level, source: line.source, warning: isFontWarning(line) })),
			inStderr: run.stderr.includes("Failed to load a font face"),
		}).toEqual({
			exitCode: 0,
			resolved: true,
			control: true,
			inLogFile: [{ level: "warn", source: "native", warning: true }],
			inStderr: false,
		});
	});

	test("records still queued when the process exits are written by the exit flush", async () => {
		const run = await runChild("font-exit", 5);
		expect({
			exitCode: run.exitCode,
			control: hasControl(run),
			delivered: run.lines.filter(isFontWarning).length,
		}).toEqual({ exitCode: 0, control: true, delivered: 5 });
	});

	test("records still queued at a hard exit (exitProcess skips the exit event) are written", async () => {
		const run = await runChild("font-hard-exit", 5);
		expect({
			exitCode: run.exitCode,
			control: hasControl(run),
			delivered: run.lines.filter(isFontWarning).length,
		}).toEqual({ exitCode: 0, control: true, delivered: 5 });
	});

	test("a record the log file cannot take at exit is written to stderr", async () => {
		const run = await runChild("font-exit-broken-file", 5);
		expect({
			exitCode: run.exitCode,
			// The same-run control: the file took no record, the TS control record included.
			linesInLogFiles: run.lines.length,
			onStderr: stderrFontWarnings(run.stderr, "omp: native log record the log file could not take:"),
		}).toEqual({ exitCode: 0, linesInLogFiles: 0, onStderr: 5 });
	});

	test("a record logged after the log's last flush is written to stderr", async () => {
		const run = await runChild("font-after-close", 3);
		expect({
			exitCode: run.exitCode,
			resolved: run.report.resolved,
			control: hasControl(run),
			inLogFile: run.lines.filter(isFontWarning).length,
			onStderr: stderrFontWarnings(run.stderr, "omp: native log record logged after the log closed:"),
		}).toEqual({ exitCode: 0, resolved: undefined, control: true, inLogFile: 0, onStderr: 3 });
	});

	test("records the full queue cannot take are counted, in a record of their own where they were logged", async () => {
		const faces = 3 * NATIVE_QUEUE_CAPACITY;
		const run = await runChild("font-flood", faces);
		const native = run.lines.filter(line => line.source === "native");
		const delivered = native.filter(isFontWarning).length;
		const counters = native.filter(line => (line.nativeLogDropped ?? 0) > 0);
		const dropped = counters.reduce((sum, line) => sum + (line.nativeLogDropped ?? 0), 0);
		const firstCount = counters[0] ? native.indexOf(counters[0]) : -1;
		expect({
			exitCode: run.exitCode,
			resolved: run.report.resolved,
			control: hasControl(run),
			// Every file logged once: each record is either in the file or in a count.
			accountedFor: delivered + dropped,
			overflowed: dropped > 0 && delivered > 0,
			// A count is a record of its own whose message gives the count it carries.
			countsSayWhatTheyCount: counters.every(
				line =>
					line.target === COUNT_TARGET &&
					line.message ===
						`${line.nativeLogDropped} native log record(s) logged here were dropped: the queue was full`,
			),
			// Records are dropped only once the queue holds a full queue's worth logged before them,
			// so the first count follows at least that many records: it stands where the drops were.
			firstCountFollowsAFullQueue: firstCount >= NATIVE_QUEUE_CAPACITY,
		}).toEqual({
			exitCode: 0,
			resolved: true,
			control: true,
			accountedFor: faces,
			overflowed: true,
			countsSayWhatTheyCount: true,
			firstCountFollowsAFullQueue: true,
		});
	});

	test("a drop count reaches a log file that takes errors only, though the records it counts do not", async () => {
		const run = await runChild("font-flood-error-level", 3 * NATIVE_QUEUE_CAPACITY, { OMP_LOG_LEVEL: "warn" });
		const native = run.lines.filter(line => line.source === "native");
		const counters = native.filter(line => (line.nativeLogDropped ?? 0) > 0);
		expect({
			exitCode: run.exitCode,
			resolved: run.report.resolved,
			// The controls: the file took the warning before the level changed, then errors only.
			control: hasControl(run),
			filteredWarning: run.lines.some(line => line.message === FILTERED_MESSAGE),
			errorControl: run.lines.some(line => line.message === ERROR_MESSAGE),
			// The forwarded warnings are below the file's level.
			warningsInLogFile: native.filter(isFontWarning).length,
			countWritten: counters.length > 0,
			dropped: counters.reduce((sum, line) => sum + (line.nativeLogDropped ?? 0), 0) > 0,
			countsSayWhatTheyCount: counters.every(
				line =>
					line.target === COUNT_TARGET &&
					line.message ===
						`${line.nativeLogDropped} native log record(s) logged here were dropped: the queue was full`,
			),
		}).toEqual({
			exitCode: 0,
			resolved: true,
			control: true,
			filteredWarning: false,
			errorControl: true,
			warningsInLogFile: 0,
			countWritten: true,
			dropped: true,
			countsSayWhatTheyCount: true,
		});
	});
});
