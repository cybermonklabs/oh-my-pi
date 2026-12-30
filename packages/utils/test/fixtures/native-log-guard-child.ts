/**
 * Child process of `native-log-stderr-guard.test.ts`: native records the log file refuses, with
 * and without the TUI's stderr guard holding fd 2. The log path is a directory, so the file takes
 * no record; html-to-markdown-rs logs `tracing::warn!(target: "html_to_markdown::convert", "custom
 * element tags detected; ...")` once per conversion. It prints a JSON report.
 *
 * argv: `<mode> <log directory>`
 * - `refused`: the control, no guard: the refused record goes to this process's stderr.
 * - `guard-refused`: the guard holds fd 2 as the TUI does (`suppressTerminalStderr()`, its target
 *   the log path, which it cannot open, so fd 2 is `/dev/null`), one record is refused, then the
 *   guard lets fd 2 go and the process exits while the file still refuses.
 * - `guard-recovers`: as `guard-refused`, but the directory is then removed so the file takes
 *   records again, and a second record is logged while the guard still holds fd 2.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { htmlToMarkdown } from "@oh-my-pi/pi-natives";
import { localDay } from "../../src/dirs";
import { isTerminalStderrSuppressed, logger, restoreTerminalStderr, suppressTerminalStderr } from "../../src/index";

const [mode, logDir] = process.argv.slice(2);
if (!mode || !logDir) throw new Error("usage: native-log-guard-child.ts <mode> <log directory>");
const CONTROL_MESSAGE = "native-log-guard control record";
const report: Record<string, unknown> = { mode };

const logPath = path.join(logDir, `omp.${localDay(new Date())}.${process.pid}.log`);
fs.mkdirSync(logPath, { recursive: true });
logger.registerLogSink(event => {
	if (event.message === CONTROL_MESSAGE) report.controlFile = event.file;
});
logger.setTransports({ file: logDir });
logger.warn(CONTROL_MESSAGE);

const fd2 = fs.fstatSync(2);
report.fd2 = fd2.isFile() ? "file" : fd2.isSocket() ? "socket" : fd2.isFIFO() ? "fifo" : "other";
if (mode !== "refused") {
	// `force` stands in for the same-terminal gate, which a test child cannot pass; the target is
	// the log path, which is what omp's guard opens.
	report.guard = suppressTerminalStderr({ force: true, redirectPath: logPath });
}

/** One conversion, and a flush that takes its record; the drain would run on a later turn. */
async function logOneRecord(): Promise<string> {
	const markdown = await htmlToMarkdown("<p>before</p><omp-guard-widget>inside</omp-guard-widget>");
	logger.flush();
	return markdown;
}

report.markdown = await logOneRecord();
if (mode === "guard-recovers") {
	fs.rmdirSync(logPath);
	report.secondMarkdown = await logOneRecord();
}
report.guardActiveAtEnd = isTerminalStderrSuppressed();
restoreTerminalStderr();
fs.writeSync(1, `${JSON.stringify(report)}\n`);
