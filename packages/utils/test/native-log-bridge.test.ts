/**
 * Rust `log` and `tracing` records of the native addon land in omp's log file.
 *
 * Each test runs `fixtures/native-log-child.ts` in a process of its own (its own HOME, log
 * directory and environment), makes a real native call site log, and reads the child's log file
 * back. The child also logs one TS record first: the same-run control that the file read here is
 * the file a `logger.warn` writes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CHILD = path.join(import.meta.dir, "fixtures", "native-log-child.ts");
/** `QUEUE_CAPACITY` in crates/pi-natives/src/native_log.rs. */
const NATIVE_QUEUE_CAPACITY = 1024;
const CONTROL_MESSAGE = "native-log-bridge control record";

/**
 * Answers `xdg-mime query default <type>` from `$XDG_CONFIG_HOME/mimeapps.list`, which is where
 * the Linux OAuth callback registration writes its default, so `NativeOAuthCallback.start()` can
 * register on a host with no desktop.
 */
const FAKE_XDG_MIME = `#!/bin/sh
[ "$1" = query ] && [ "$2" = default ] || exit 1
list="\${XDG_CONFIG_HOME:-$HOME/.config}/mimeapps.list"
[ -f "$list" ] || exit 0
exec awk -v key="$3=" '/^\\[/ { inside = ($0 == "[Default Applications]") } inside && index($0, key) == 1 { value = substr($0, length(key) + 1); sub(/;.*/, "", value); print value; exit }' "$list"
`;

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

async function runChild(mode: string, ...args: string[]): Promise<ChildRun> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-log-"));
	scratch.push(root);
	const home = path.join(root, "home");
	const bin = path.join(root, "bin");
	const logDir = path.join(root, "logs");
	for (const dir of [home, bin, logDir]) fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(bin, "xdg-mime"), FAKE_XDG_MIME, { mode: 0o755 });
	fs.writeFileSync(path.join(bin, "update-desktop-database"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		// A remote, WSL or named-desktop session would change where the registration goes.
		if (value === undefined || /^(SSH_|WSL_)/.test(key)) continue;
		if (key === "XDG_CURRENT_DESKTOP" || key === "OMP_LOG_LEVEL") continue;
		env[key] = value;
	}
	Object.assign(env, {
		HOME: home,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_DATA_HOME: path.join(home, ".local", "share"),
		DISPLAY: ":0",
		PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
	});

	const child = Bun.spawn([process.execPath, CHILD, mode, logDir, ...args], {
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

const isWatchFallback = (line: LogLine): boolean =>
	line.target === "pi_natives::oauth_callback" &&
	/^OAuth callback (watch on .* failed|watcher unavailable), polling instead: /.test(line.message ?? "");

/** Lines of `stderr` that say a watch fallback record missed the log file, after `prefix`. */
function stderrWatchFallbacks(stderr: string, prefix: string): number {
	return stderr
		.split("\n")
		.filter(
			line =>
				line.startsWith(`${prefix} warn pi_natives::oauth_callback: `) &&
				/OAuth callback (watch on .* failed|watcher unavailable), polling instead: /.test(line),
		).length;
}

describe.skipIf(process.platform !== "linux")("native log records in omp's log file", () => {
	test("pi-natives' own log::warn! (the OAuth callback watch fallback) lands as a warn record", async () => {
		const run = await runChild("oauth-warn");
		const native = run.lines.filter(line => line.target === "pi_natives::oauth_callback");
		expect({
			exitCode: run.exitCode,
			started: run.report.started,
			rejected: run.report.rejected,
			control: run.lines.some(line => line.message === CONTROL_MESSAGE),
			inLogFile: native.map(line => ({ level: line.level, source: line.source, fallback: isWatchFallback(line) })),
			inStderr: run.stderr.includes("OAuth callback watch on"),
		}).toEqual({
			exitCode: 0,
			started: true,
			rejected: 1,
			control: true,
			inLogFile: [{ level: "warn", source: "native", fallback: true }],
			inStderr: false,
		});
	});

	test("a linked crate's tracing::warn! (html-to-markdown-rs on a custom element) lands as a warn record", async () => {
		const run = await runChild("html-tracing");
		const native = run.lines.filter(line => line.target === "html_to_markdown::convert");
		expect({
			exitCode: run.exitCode,
			converted: typeof run.report.markdown === "string" && run.report.markdown.includes("inside"),
			control: run.lines.some(line => line.message === CONTROL_MESSAGE),
			customElementWarning: native.some(
				line =>
					line.level === "warn" &&
					line.source === "native" &&
					(line.message ?? "").startsWith("custom element tags detected; "),
			),
		}).toEqual({ exitCode: 0, converted: true, control: true, customElementWarning: true });
	});

	test("records still queued when the process exits are written by the exit flush", async () => {
		const run = await runChild("oauth-exit");
		expect({
			exitCode: run.exitCode,
			started: run.report.started,
			control: run.lines.some(line => line.message === CONTROL_MESSAGE),
			delivered: run.lines.filter(isWatchFallback).length,
		}).toEqual({ exitCode: 0, started: true, control: true, delivered: 5 });
	});

	test("records still queued at a hard exit (exitProcess skips the exit event) are written", async () => {
		const run = await runChild("oauth-hard-exit");
		expect({
			exitCode: run.exitCode,
			started: run.report.started,
			control: run.lines.some(line => line.message === CONTROL_MESSAGE),
			delivered: run.lines.filter(isWatchFallback).length,
		}).toEqual({ exitCode: 0, started: true, control: true, delivered: 5 });
	});

	test("a record the log file cannot take at exit is written to stderr", async () => {
		const run = await runChild("oauth-exit-broken-file");
		expect({
			exitCode: run.exitCode,
			started: run.report.started,
			// The same-run control: the file took no record, the TS control record included.
			controlFile: run.report.controlFile,
			onStderr: stderrWatchFallbacks(run.stderr, "omp: native log record the log file could not take:"),
		}).toEqual({ exitCode: 0, started: true, controlFile: "failed", onStderr: 5 });
	});

	test("a record logged after the log's last flush is written to stderr", async () => {
		const run = await runChild("oauth-after-close");
		expect({
			exitCode: run.exitCode,
			started: run.report.started,
			control: run.lines.some(line => line.message === CONTROL_MESSAGE),
			inLogFile: run.lines.filter(isWatchFallback).length,
			onStderr: stderrWatchFallbacks(run.stderr, "omp: native log record logged after the log closed:"),
		}).toEqual({ exitCode: 0, started: true, control: true, inLogFile: 0, onStderr: 3 });
	});

	test("records the full queue cannot take are counted, in a record of their own where they were logged", async () => {
		const waits = 3 * NATIVE_QUEUE_CAPACITY;
		const run = await runChild("oauth-flood", String(waits));
		const native = run.lines.filter(line => line.source === "native");
		const delivered = native.filter(isWatchFallback).length;
		const counters = native.filter(line => (line.nativeLogDropped ?? 0) > 0);
		const dropped = counters.reduce((sum, line) => sum + (line.nativeLogDropped ?? 0), 0);
		const firstCount = counters[0] ? native.indexOf(counters[0]) : -1;
		expect({
			exitCode: run.exitCode,
			started: run.report.started,
			waits: run.report.waits,
			control: run.lines.some(line => line.message === CONTROL_MESSAGE),
			// Every wait logged once: each record is either in the file or in a count.
			accountedFor: delivered + dropped,
			overflowed: dropped > 0 && delivered > 0,
			// A count is a record of its own whose message gives the count it carries.
			countsSayWhatTheyCount: counters.every(
				line =>
					line.target === "pi_natives::native_log" &&
					line.message ===
						`${line.nativeLogDropped} native log record(s) logged here were dropped: the queue was full`,
			),
			// Records are dropped only once the queue holds a full queue's worth logged before them,
			// so the first count follows at least that many records: it stands where the drops were.
			firstCountFollowsAFullQueue: firstCount >= NATIVE_QUEUE_CAPACITY,
		}).toEqual({
			exitCode: 0,
			started: true,
			waits,
			control: true,
			accountedFor: waits,
			overflowed: true,
			countsSayWhatTheyCount: true,
			firstCountFollowsAFullQueue: true,
		});
	});
});
