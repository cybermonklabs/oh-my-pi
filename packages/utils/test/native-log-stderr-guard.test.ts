/**
 * A native record the log file refuses goes to stderr, except while the TUI's terminal output
 * guard holds fd 2: fd 2 is then the log file itself or `/dev/null`, so the record is counted, and
 * the count is written where the records were logged once the log file takes a record again, or to
 * stderr once the guard lets fd 2 go, at the latest when the process exits. A refused count record
 * counts as the records it counts, so the report accounts for every record lost there, and the
 * report is written whatever level the log file takes.
 *
 * Each test runs `fixtures/native-log-guard-child.ts` in a process of its own (its own HOME, log
 * directory and environment; fontdb logs once per file, see `fixtures/native-log-env.ts`). The
 * child's fd 2 is a regular file: the guard reopens fd 2 through `/dev/fd/2`, which Bun's `"pipe"`
 * (a socket on Linux) refuses, and a guard that stays off would leave these rows blind. Each row
 * reads the guard's state back from the child.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childEnvironment, FONTDB_TARGET, FONTDB_WARNING, isFontWarningText } from "./fixtures/native-log-env";

const CHILD = path.join(import.meta.dir, "fixtures", "native-log-guard-child.ts");
const REFUSED_PREFIX = `omp: native log record the log file could not take: warn ${FONTDB_TARGET}: ${FONTDB_WARNING}`;
const COUNT_TEXT =
	"native log record(s) logged here were not written: the log file refused them while the terminal UI held stderr";
const FILTERED_MESSAGE = "native-log-guard record below the file's level";
const ERROR_MESSAGE = "native-log-guard error control record";
/** Three native queues' worth of files: the queue holds 1024 records. */
const FLOOD = 3 * 1024;

interface LogLine {
	message?: string;
	source?: string;
	target?: string;
	nativeLogRefused?: number;
	nativeLogDropped?: number;
}

interface ChildRun {
	exitCode: number;
	report: Record<string, unknown>;
	stderr: string[];
	native: LogLine[];
	messages: string[];
}

const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

async function runChild(mode: string, faces: number, extraEnv: Record<string, string> = {}): Promise<ChildRun> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-log-guard-"));
	scratch.push(root);
	const logDir = path.join(root, "logs");
	fs.mkdirSync(logDir, { recursive: true });
	const stderrPath = path.join(root, "stderr.txt");
	const stderrFd = fs.openSync(stderrPath, "w");
	const child = Bun.spawn([process.execPath, CHILD, mode, logDir], {
		cwd: path.join(import.meta.dir, ".."),
		env: childEnvironment(root, faces, extraEnv),
		stdin: "ignore",
		stdout: "pipe",
		stderr: stderrFd,
	});
	fs.closeSync(stderrFd);
	const stdout = await new Response(child.stdout).text();
	const exitCode = await child.exited;
	let report: Record<string, unknown> = { stdout };
	try {
		report = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
	} catch {
		// Kept as the raw stdout above, which the assertions then show.
	}
	const native: LogLine[] = [];
	const messages: string[] = [];
	for (const name of fs.readdirSync(logDir)) {
		const file = path.join(logDir, name);
		if (!fs.statSync(file).isFile()) continue;
		for (const text of fs.readFileSync(file, "utf8").split("\n")) {
			if (!text.trim()) continue;
			let line: LogLine;
			try {
				line = JSON.parse(text);
			} catch {
				// A line that is not a record is no native record either.
				continue;
			}
			messages.push(line.message ?? "");
			if (line.source === "native") native.push(line);
		}
	}
	return { exitCode, report, stderr: fs.readFileSync(stderrPath, "utf8").split("\n"), native, messages };
}

const startsWith = (run: ChildRun, prefix: string): number => run.stderr.filter(line => line.startsWith(prefix)).length;

/** The native lines in the log file, a fontdb warning shortened to "font warning". */
const nativeSummary = (run: ChildRun) =>
	run.native.map(line => ({
		refused: line.nativeLogRefused,
		dropped: line.nativeLogDropped,
		message: isFontWarningText(line.message) ? "font warning" : line.message,
	}));

describe.skipIf(process.platform !== "linux")("native records the log file refuses", () => {
	test("control: with no guard, a refused record is written to stderr", async () => {
		const run = await runChild("refused", 1);
		expect({
			exitCode: run.exitCode,
			fd2: run.report.fd2,
			resolved: run.report.resolved,
			linesInLogFile: run.messages.length,
			refusedOnStderr: startsWith(run, REFUSED_PREFIX),
			countOnStderr: startsWith(run, "omp: 1 native log record(s) logged here"),
		}).toEqual({
			exitCode: 0,
			fd2: "file",
			resolved: true,
			linesInLogFile: 0,
			refusedOnStderr: 1,
			countOnStderr: 0,
		});
	});

	test("while the stderr guard holds fd 2, a refused record is counted, and the count reaches stderr once the guard lets go", async () => {
		const run = await runChild("guard-refused", 1);
		expect({
			exitCode: run.exitCode,
			fd2: run.report.fd2,
			guard: run.report.guard,
			guardActiveAtEnd: run.report.guardActiveAtEnd,
			resolved: run.report.resolved,
			refusedOnStderr: startsWith(run, REFUSED_PREFIX),
			countLines: run.stderr.filter(line => line === `omp: 1 ${COUNT_TEXT}`).length,
		}).toEqual({
			exitCode: 0,
			fd2: "file",
			guard: true,
			guardActiveAtEnd: true,
			resolved: true,
			refusedOnStderr: 0,
			countLines: 1,
		});
	});

	test("a count the log file still refuses when the process exits under the stderr guard reaches stderr: the exit lets the guard go", async () => {
		const run = await runChild("guard-refused-until-exit", 1);
		expect({
			exitCode: run.exitCode,
			fd2: run.report.fd2,
			guard: run.report.guard,
			guardActiveAtEnd: run.report.guardActiveAtEnd,
			resolved: run.report.resolved,
			refusedOnStderr: startsWith(run, REFUSED_PREFIX),
			countLines: run.stderr.filter(line => line === `omp: 1 ${COUNT_TEXT}`).length,
		}).toEqual({
			exitCode: 0,
			fd2: "file",
			guard: true,
			guardActiveAtEnd: true,
			resolved: true,
			refusedOnStderr: 0,
			countLines: 1,
		});
	});

	test("while the stderr guard holds fd 2, the count is written to the log file once it takes records again", async () => {
		const run = await runChild("guard-recovers", 1);
		expect({
			exitCode: run.exitCode,
			guard: run.report.guard,
			guardActiveAtEnd: run.report.guardActiveAtEnd,
			resolved: run.report.resolved,
			native: nativeSummary(run),
			onStderr: run.stderr.filter(line => line.startsWith("omp: ")).length,
		}).toEqual({
			exitCode: 0,
			guard: true,
			guardActiveAtEnd: true,
			resolved: true,
			native: [{ refused: 1, dropped: undefined, message: `1 ${COUNT_TEXT}` }],
			onStderr: 0,
		});
	});

	test("the count reaches a recovered log file that takes errors only", async () => {
		const run = await runChild("guard-recovers-error-level", 3, { OMP_LOG_LEVEL: "warn" });
		expect({
			exitCode: run.exitCode,
			guard: run.report.guard,
			guardActiveAtEnd: run.report.guardActiveAtEnd,
			resolved: run.report.resolved,
			// The controls: the recovered file takes errors and filters warnings out.
			filteredWarning: run.messages.includes(FILTERED_MESSAGE),
			errorControl: run.messages.includes(ERROR_MESSAGE),
			native: nativeSummary(run),
			onStderr: run.stderr.filter(line => line.startsWith("omp: ")).length,
		}).toEqual({
			exitCode: 0,
			guard: true,
			guardActiveAtEnd: true,
			resolved: true,
			filteredWarning: false,
			errorControl: true,
			native: [{ refused: 3, dropped: undefined, message: `3 ${COUNT_TEXT}` }],
			onStderr: 0,
		});
	});

	/** Every record a flood row logged, as the log file accounts for it. */
	const accountFor = (run: ChildRun) => {
		let warnings = 0;
		let dropped = 0;
		let refused = 0;
		for (const line of run.native) {
			if (isFontWarningText(line.message)) warnings++;
			dropped += line.nativeLogDropped ?? 0;
			refused += line.nativeLogRefused ?? 0;
		}
		return { warnings, dropped, refused };
	};

	test("control: while the stderr guard holds fd 2 and the log file takes records, a burst that overflows the native queue is accounted for", async () => {
		const run = await runChild("guard-flood", FLOOD);
		const counts = accountFor(run);
		expect({
			exitCode: run.exitCode,
			guard: run.report.guard,
			guardActiveAtEnd: run.report.guardActiveAtEnd,
			resolved: run.report.resolved,
			overflowed: counts.dropped > 0,
			refused: counts.refused,
			accountedFor: counts.warnings + counts.dropped,
		}).toEqual({
			exitCode: 0,
			guard: true,
			guardActiveAtEnd: true,
			resolved: true,
			overflowed: true,
			refused: 0,
			accountedFor: FLOOD,
		});
	});

	test("while the stderr guard holds fd 2, a log file that refused a burst and its drop counts reports every record lost once it takes records again", async () => {
		const run = await runChild("guard-recovers-flood", FLOOD);
		const counts = accountFor(run);
		expect({
			exitCode: run.exitCode,
			guard: run.report.guard,
			guardActiveAtEnd: run.report.guardActiveAtEnd,
			resolved: run.report.resolved,
			// The file refused the whole burst.
			warnings: counts.warnings,
			overflowed: counts.dropped > 0,
			accountedFor: counts.warnings + counts.dropped + counts.refused,
			onStderr: run.stderr.filter(line => line.startsWith("omp: ")).length,
		}).toEqual({
			exitCode: 0,
			guard: true,
			guardActiveAtEnd: true,
			resolved: true,
			warnings: 0,
			overflowed: true,
			accountedFor: FLOOD,
			onStderr: 0,
		});
	});
});
