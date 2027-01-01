/**
 * A flush source that throws is reported in the log file, or, when the file refuses the report and
 * the TUI's terminal output guard is off, through the stderr writer the source registered with:
 * the logger's own blocking write to fd 2 would hold the flush on a full stderr pipe. On the
 * process's last flush, a source that throws lost its records, so an exit that would report
 * success exits 1.
 *
 * The logger's new exports are reached through the namespace, so the file also loads where they do
 * not exist.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { localDay } from "../src/dirs";
import { logger } from "../src/index";
import { childEnvironment } from "./fixtures/native-log-env";

const REPORT = "omp: a log source could not hand over its records: Error: take failed";
const CONTROL_MESSAGE = "logger-flush-source control record";

/** Optional: where the logger has no flush sources this reads undefined, and the rows read so. */
const registerFlushSource = logger.registerFlushSource as typeof logger.registerFlushSource | undefined;

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function scratchDir(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-flush-source-"));
	cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

/** A log directory whose log file is a directory when `refuse` is set, so the file takes nothing. */
function logDirectory(refuse: boolean): string {
	const root = scratchDir();
	if (refuse) fs.mkdirSync(path.join(root, `omp.${localDay(new Date())}.${process.pid}.log`));
	logger.setTransports({ file: root });
	cleanups.push(() => logger.setTransports({ file: false }));
	return root;
}

function logText(root: string): string {
	return fs
		.readdirSync(root)
		.filter(name => fs.statSync(path.join(root, name)).isFile())
		.map(name => fs.readFileSync(path.join(root, name), "utf8"))
		.join("");
}

/** Register a source that throws on every flush; returns the lines its writer received. */
function throwingSource(): string[] {
	const lines: string[] = [];
	const dispose = registerFlushSource?.(
		() => {
			throw new Error("take failed");
		},
		line => lines.push(line),
	);
	if (dispose) cleanups.push(dispose);
	return lines;
}

/**
 * A process that logs the control record to `logDir`, registers a source that throws when
 * `throwing` is set, and exits by itself; its exit code. A process of its own: the last flush runs
 * once per process, and its answer sets the exit status.
 */
async function exitWithSource(logDir: string, throwing: boolean): Promise<number> {
	const index = JSON.stringify(path.join(import.meta.dir, "..", "src", "index.ts"));
	const script = [
		`import { logger } from ${index};`,
		`logger.setTransports({ file: ${JSON.stringify(logDir)} });`,
		`logger.warn(${JSON.stringify(CONTROL_MESSAGE)});`,
		throwing
			? `logger.registerFlushSource?.(() => { throw new Error("take failed"); }, line => process.stderr.write(line + "\\n"));`
			: "",
	].join("\n");
	const child = Bun.spawn([process.execPath, "-e", script], {
		cwd: path.join(import.meta.dir, ".."),
		env: childEnvironment(scratchDir(), 0),
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	return child.exited;
}

describe("a flush source that throws", () => {
	test("is reported in the log file when the file takes the report, not on stderr", () => {
		const root = logDirectory(false);
		const lines = throwingSource();
		// The same-run control: the file read here is the file a `logger.warn` writes.
		logger.warn(CONTROL_MESSAGE);
		logger.flush();
		const text = logText(root);
		expect({
			control: text.includes(CONTROL_MESSAGE),
			inLogFile: text.includes("a log source could not hand over its records"),
			lines,
		}).toEqual({ control: true, inLogFile: true, lines: [] });
	});

	test("is reported through the writer it registered with when the log file refuses the report", () => {
		const root = logDirectory(true);
		const lines = throwingSource();
		logger.warn(CONTROL_MESSAGE);
		logger.flush();
		expect({
			// The same-run control: the file took nothing, the `logger.warn` record included.
			logText: logText(root),
			lines,
		}).toEqual({ logText: "", lines: [REPORT] });
	});

	test("on the process's last flush, makes an exit that would report success exit 1", async () => {
		const quiet = scratchDir();
		const throwing = scratchDir();
		const [quietExit, throwingExit] = await Promise.all([
			exitWithSource(quiet, false),
			exitWithSource(throwing, true),
		]);
		const text = logText(throwing);
		expect({
			// The control: the same process without the source exits 0, and its file took the record.
			quietExit,
			quietControl: logText(quiet).includes(CONTROL_MESSAGE),
			throwingExit,
			control: text.includes(CONTROL_MESSAGE),
			inLogFile: text.includes("a log source could not hand over its records"),
		}).toEqual({ quietExit: 0, quietControl: true, throwingExit: 1, control: true, inLogFile: true });
	});
});
