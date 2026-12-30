/**
 * A host of the native addon that registers no native log sink (`omp zsh|bash|sh`, or any other
 * importer of `@oh-my-pi/pi-natives` alone) still gets the addon's Rust log records: the addon
 * writes the records still queued to stderr when the process exits.
 *
 * Each test runs `fixtures/native-log-no-logger-child.ts` in a process of its own (its own HOME,
 * log directory and environment) and reads its stderr and every log file it wrote.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CHILD = path.join(import.meta.dir, "fixtures", "native-log-no-logger-child.ts");
const CONTROL_LINE = "native-log-no-logger control";
const WARNING = "custom element tags detected; ";
const NO_LOGGER_PREFIX = `omp: native log record that no logger took before exit: warn html_to_markdown::convert: ${WARNING}`;

interface ChildRun {
	exitCode: number;
	report: Record<string, unknown>;
	stderr: string[];
	logText: string;
}

const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

function logText(dir: string): string {
	let text = "";
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) text += logText(full);
		else if (entry.isFile() && entry.name.endsWith(".log")) text += fs.readFileSync(full, "utf8");
	}
	return text;
}

async function runChild(mode: string): Promise<ChildRun> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-log-no-logger-"));
	scratch.push(root);
	const home = path.join(root, "home");
	const logDir = path.join(root, "logs");
	for (const dir of [home, logDir]) fs.mkdirSync(dir, { recursive: true });
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "OMP_LOG_LEVEL") env[key] = value;
	}
	Object.assign(env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") });
	const child = Bun.spawn([process.execPath, CHILD, mode, logDir], {
		cwd: path.join(import.meta.dir, ".."),
		env,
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
	// Every place a person could find the record: this process's stderr and any log file it wrote.
	return { exitCode, report, stderr: stderr.split("\n"), logText: logText(root) };
}

const converted = (run: ChildRun): boolean => String(run.report.markdown ?? "").includes("inside");
const onStderr = (run: ChildRun): number => run.stderr.filter(line => line.startsWith(NO_LOGGER_PREFIX)).length;
const inLogFile = (run: ChildRun): number => run.logText.split(WARNING).length - 1;

describe.skipIf(process.platform !== "linux")("native log records with no logger registered", () => {
	test("control: a logger registered before the exit takes the record, and stderr stays clear", async () => {
		const run = await runChild("natives-then-utils");
		expect({
			exitCode: run.exitCode,
			converted: converted(run),
			control: run.stderr.includes(CONTROL_LINE),
			inLogFile: inLogFile(run),
			onStderr: onStderr(run),
		}).toEqual({ exitCode: 0, converted: true, control: true, inLogFile: 1, onStderr: 0 });
	});

	test("a process that imports the addon alone writes its queued record to stderr at exit", async () => {
		const run = await runChild("natives-only");
		expect({
			exitCode: run.exitCode,
			converted: converted(run),
			control: run.stderr.includes(CONTROL_LINE),
			inLogFile: inLogFile(run),
			onStderr: onStderr(run),
		}).toEqual({ exitCode: 0, converted: true, control: true, inLogFile: 0, onStderr: 1 });
	});

	test("an exit that skips the exit event (process.reallyExit) still writes the queued record", async () => {
		const run = await runChild("natives-only-really-exit");
		expect({
			exitCode: run.exitCode,
			converted: converted(run),
			control: run.stderr.includes(CONTROL_LINE),
			onStderr: onStderr(run),
		}).toEqual({ exitCode: 0, converted: true, control: true, onStderr: 1 });
	});

	test("a host that loads the addon only in a worker thread writes the worker's record to stderr", async () => {
		const run = await runChild("worker-only");
		expect({
			exitCode: run.exitCode,
			workerExit: run.report.workerExit,
			converted: converted(run),
			control: run.stderr.includes(CONTROL_LINE),
			onStderr: onStderr(run),
		}).toEqual({ exitCode: 0, workerExit: 0, converted: true, control: true, onStderr: 1 });
	});
});
