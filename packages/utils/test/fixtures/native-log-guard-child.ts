/**
 * Child process of `native-log-stderr-guard.test.ts`: native records the log file refuses, with
 * and without the TUI's terminal output guard holding fd 2. In the refusing modes the log path is a
 * directory, so the file takes no record. fontdb logs once per file the test's `FONTCONFIG_FILE`
 * names, through the addon's first `resolveSnapcompactFont` call (`native-log-env.ts`). It prints
 * a JSON report.
 *
 * argv: `<mode> <log directory>`
 * - `refused`: the control, no guard: the refused record goes to this process's stderr.
 * - `guard-refused`: the guard holds fd 2 as the TUI does (`guardTerminalOutput()`, its target the
 *   log path, which it cannot open, so fd 2 is `/dev/null`), the record is refused, then the guard
 *   lets fd 2 go and the process exits while the file still refuses.
 * - `guard-refused-until-exit`: as `guard-refused`, but the guard still holds fd 2 when the process
 *   exits.
 * - `guard-recovers`: as `guard-refused`, but the directory is then removed so the file takes
 *   records again, and a flush runs while the guard still holds fd 2.
 * - `guard-recovers-error-level`: as `guard-recovers`, started with `OMP_LOG_LEVEL=warn` by the
 *   test; before the file takes records again the child sets `OMP_LOG_LEVEL=error` and rebuilds
 *   the transports, so the file takes errors only.
 * - `guard-flood`: the control for the next mode. The guard holds fd 2, the log file takes every
 *   record, and the load runs while this thread sleeps, so the native queue (1024 records)
 *   overflows and reports its drops in count records.
 * - `guard-recovers-flood`: as `guard-flood`, but the log file refuses the whole burst (its path
 *   is a directory), then takes records again and a flush runs, the guard still holding fd 2.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { localDay } from "../../src/dirs";
import { guardTerminalOutput, isTerminalOutputGuarded, logger, releaseTerminalOutput } from "../../src/index";

const [mode, logDir] = process.argv.slice(2);
if (!mode || !logDir) throw new Error("usage: native-log-guard-child.ts <mode> <log directory>");
const CONTROL_MESSAGE = "native-log-guard control record";
const FILTERED_MESSAGE = "native-log-guard record below the file's level";
const ERROR_MESSAGE = "native-log-guard error control record";
const report: Record<string, unknown> = { mode };

const logPath = path.join(logDir, `omp.${localDay(new Date())}.${process.pid}.log`);
if (mode !== "guard-flood") fs.mkdirSync(logPath, { recursive: true });
logger.setTransports({ file: logDir });
logger.warn(CONTROL_MESSAGE);

const fd2 = fs.fstatSync(2);
report.fd2 = fd2.isFile() ? "file" : fd2.isSocket() ? "socket" : fd2.isFIFO() ? "fifo" : "other";
if (mode !== "refused") {
	// `force` stands in for the same-terminal gate, which a test child cannot pass; the target is
	// the log path, which is what omp's guard opens.
	report.guard = guardTerminalOutput({ force: true, redirectPath: logPath });
}

/** The font load; with `sleepMs` this thread sleeps through it and drains nothing. Then a flush. */
async function loadFonts(sleepMs: number): Promise<void> {
	const load = natives.resolveSnapcompactFont("A");
	if (sleepMs > 0) Bun.sleepSync(sleepMs);
	await load;
	report.resolved = true;
	// The drain would run on a later turn; the flush takes the records now.
	logger.flush();
}

switch (mode) {
	case "guard-flood":
	case "guard-recovers-flood":
		await loadFonts(2500);
		break;
	default:
		await loadFonts(0);
}
if (mode.startsWith("guard-recovers")) {
	if (mode === "guard-recovers-error-level") {
		process.env.OMP_LOG_LEVEL = "error";
		logger.setTransports({ file: logDir });
	}
	fs.rmdirSync(logPath);
	if (mode === "guard-recovers-error-level") {
		// The controls that the file now takes errors only.
		logger.warn(FILTERED_MESSAGE);
		logger.error(ERROR_MESSAGE);
	}
	logger.flush();
}
report.guardActiveAtEnd = isTerminalOutputGuarded("stderr");
if (mode !== "guard-refused-until-exit") releaseTerminalOutput();
fs.writeSync(1, `${JSON.stringify(report)}\n`);
