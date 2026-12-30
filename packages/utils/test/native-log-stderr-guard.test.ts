/**
 * A native record the log file refuses goes to stderr, except while the TUI's stderr guard holds
 * fd 2: fd 2 is then the log file itself or `/dev/null`, so the record is counted, and the count is
 * written where the records were logged once the log file takes a record again, or to stderr once
 * the guard lets fd 2 go.
 *
 * Each test runs `fixtures/native-log-guard-child.ts` in a process of its own (its own HOME, log
 * directory and environment). The child's fd 2 is a regular file: the guard reopens fd 2 through
 * `/dev/fd/2`, which Bun's `"pipe"` (a socket on Linux) refuses, and a guard that stays off would
 * leave these rows blind. Each row reads the guard's state back from the child.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CHILD = path.join(import.meta.dir, "fixtures", "native-log-guard-child.ts");
const WARNING = "custom element tags detected; ";
const REFUSED_PREFIX = `omp: native log record the log file could not take: warn html_to_markdown::convert: ${WARNING}`;
const COUNT_TEXT =
	"native log record(s) logged here were not written: the log file refused them while the terminal UI held stderr";

interface LogLine {
	message?: string;
	source?: string;
	target?: string;
	nativeLogRefused?: number;
}

interface ChildRun {
	exitCode: number;
	report: Record<string, unknown>;
	stderr: string[];
	native: LogLine[];
}

const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

async function runChild(mode: string): Promise<ChildRun> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-log-guard-"));
	scratch.push(root);
	const home = path.join(root, "home");
	const logDir = path.join(root, "logs");
	for (const dir of [home, logDir]) fs.mkdirSync(dir, { recursive: true });
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "OMP_LOG_LEVEL") env[key] = value;
	}
	Object.assign(env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") });
	const stderrPath = path.join(root, "stderr.txt");
	const stderrFd = fs.openSync(stderrPath, "w");
	const child = Bun.spawn([process.execPath, CHILD, mode, logDir], {
		cwd: path.join(import.meta.dir, ".."),
		env,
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
			if (line.source === "native") native.push(line);
		}
	}
	return { exitCode, report, stderr: fs.readFileSync(stderrPath, "utf8").split("\n"), native };
}

const startsWith = (run: ChildRun, prefix: string): number => run.stderr.filter(line => line.startsWith(prefix)).length;

describe.skipIf(process.platform !== "linux")("native records the log file refuses", () => {
	test("control: with no guard, a refused record is written to stderr", async () => {
		const run = await runChild("refused");
		expect({
			exitCode: run.exitCode,
			controlFile: run.report.controlFile,
			fd2: run.report.fd2,
			converted: String(run.report.markdown ?? "").includes("inside"),
			refusedOnStderr: startsWith(run, REFUSED_PREFIX),
			countOnStderr: startsWith(run, "omp: 1 native log record(s) logged here"),
		}).toEqual({
			exitCode: 0,
			controlFile: "failed",
			fd2: "file",
			converted: true,
			refusedOnStderr: 1,
			countOnStderr: 0,
		});
	});

	test("while the stderr guard holds fd 2, a refused record is counted, and the count reaches stderr once the guard lets go", async () => {
		const run = await runChild("guard-refused");
		expect({
			exitCode: run.exitCode,
			controlFile: run.report.controlFile,
			fd2: run.report.fd2,
			guard: run.report.guard,
			guardActiveAtEnd: run.report.guardActiveAtEnd,
			converted: String(run.report.markdown ?? "").includes("inside"),
			refusedOnStderr: startsWith(run, REFUSED_PREFIX),
			countLines: run.stderr.filter(line => line === `omp: 1 ${COUNT_TEXT}`).length,
		}).toEqual({
			exitCode: 0,
			controlFile: "failed",
			fd2: "file",
			guard: true,
			guardActiveAtEnd: true,
			converted: true,
			refusedOnStderr: 0,
			countLines: 1,
		});
	});

	test("while the stderr guard holds fd 2, the count is written to the log file where the records were logged once it takes records again", async () => {
		const run = await runChild("guard-recovers");
		expect({
			exitCode: run.exitCode,
			guard: run.report.guard,
			guardActiveAtEnd: run.report.guardActiveAtEnd,
			converted: String(run.report.secondMarkdown ?? "").includes("inside"),
			// The refused record, then the second one: the count comes first, in its place.
			native: run.native.map(line => ({
				refused: line.nativeLogRefused,
				message: (line.message ?? "").startsWith(WARNING) ? "custom element" : line.message,
			})),
			onStderr: run.stderr.filter(line => line.startsWith("omp: ")).length,
		}).toEqual({
			exitCode: 0,
			guard: true,
			guardActiveAtEnd: true,
			converted: true,
			native: [
				{ refused: 1, message: `1 ${COUNT_TEXT}` },
				{ refused: undefined, message: "custom element" },
			],
			onStderr: 0,
		});
	});
});
