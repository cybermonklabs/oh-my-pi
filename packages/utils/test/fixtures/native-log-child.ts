/**
 * Child process of `native-log-bridge.test.ts`. It loads the utils barrel as omp does, points the
 * logger at a known directory, makes fontdb log through the addon's first
 * `resolveSnapcompactFont` call (one `log::warn!` per file the test's `FONTCONFIG_FILE` names; see
 * `native-log-env.ts`), and prints a JSON report.
 *
 * argv: `<mode> <log directory>`
 * - `font-warn`: the call, awaited, then a flush.
 * - `font-exit`: the call while this thread sleeps, then `process.exit` in the same synchronous
 *   run: no event loop turn comes between, so no drain runs and only the exit flush can write
 *   the records.
 * - `font-hard-exit`: the same, ending through postmortem's `exitProcess`, as the signal and fatal
 *   handlers do: its exit skips the `exit` event.
 * - `font-exit-broken-file`: `font-exit` with a directory where the log file goes, so the file
 *   takes no record.
 * - `font-after-close`: `process.exit` first; an `exit` listener registered after the logger's
 *   makes the call, so its records are logged after the log's last flush.
 * - `font-flood`: the call while this thread sleeps, so the native queue overflows before
 *   anything drains it.
 * - `font-flood-error-level`: the test starts the child with `OMP_LOG_LEVEL=warn`, so the addon
 *   forwards warnings; the child then sets `OMP_LOG_LEVEL=error` and rebuilds the transports, so
 *   the log file takes errors only, and floods as `font-flood`. The rows reach no native error
 *   site, so this forces the level map instead: forwarded records the file filters out, then a
 *   drop count.
 *
 * New exports are reached through the namespace, so the file also loads where they do not exist.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { localDay } from "../../src/dirs";
import { logger, postmortem } from "../../src/index";

const [mode, logDir] = process.argv.slice(2);
if (!mode || !logDir) throw new Error("usage: native-log-child.ts <mode> <log directory>");
const CONTROL_MESSAGE = "native-log-bridge control record";
const FILTERED_MESSAGE = "native-log-bridge record below the file's level";
const ERROR_MESSAGE = "native-log-bridge error control record";
const report: Record<string, unknown> = { mode };

if (mode === "font-exit-broken-file") {
	// The name the file sink opens: a directory there makes every write to the log file fail.
	fs.mkdirSync(path.join(logDir, `omp.${localDay(new Date())}.${process.pid}.log`));
}
logger.setTransports({ file: logDir });
// The same-run control: a TS record lands in the file the native records are looked for in.
logger.warn(CONTROL_MESSAGE);
if (mode === "font-flood-error-level") {
	process.env.OMP_LOG_LEVEL = "error";
	logger.setTransports({ file: logDir });
	// The controls that the file now takes errors only.
	logger.warn(FILTERED_MESSAGE);
	logger.error(ERROR_MESSAGE);
}

/** Make fontdb load the test's files and log, without waiting for it. */
function startFontLoad(): Promise<unknown> {
	return natives.resolveSnapcompactFont("A").then(
		face => {
			report.resolved = true;
			return face;
		},
		error => {
			report.resolveError = String(error);
		},
	);
}

/**
 * The font load while this thread sleeps, then `exit` in the same synchronous run: no event loop
 * turn comes between, so no drain runs and the records are still queued.
 */
function exitWithQueuedRecords(exit: () => void): void {
	void startFontLoad();
	Bun.sleepSync(1500);
	report.logPath = logger.currentLogFile();
	fs.writeSync(1, `${JSON.stringify(report)}\n`);
	exit();
}

switch (mode) {
	case "font-exit":
	case "font-exit-broken-file":
		exitWithQueuedRecords(() => process.exit(0));
		break;
	case "font-hard-exit":
		exitWithQueuedRecords(() => postmortem.exitProcess(0));
		break;
	case "font-after-close":
		// Registered after the logger's own listener, so this runs after the log's last flush.
		process.on("exit", () => {
			void startFontLoad();
			Bun.sleepSync(1500);
			report.logPath = logger.currentLogFile();
			fs.writeSync(1, `${JSON.stringify(report)}\n`);
		});
		process.exit(0);
		break;
	case "font-warn":
		await startFontLoad();
		break;
	case "font-flood":
	case "font-flood-error-level": {
		const load = startFontLoad();
		// While this thread sleeps it drains nothing: every record goes into the native queue.
		Bun.sleepSync(2500);
		await load;
		break;
	}
	default:
		throw new Error(`unknown mode ${mode}`);
}

// A drain queued by the last native record runs on a later turn of the event loop.
await Bun.sleep(500);
logger.flush();
report.logPath = logger.currentLogFile();
process.stdout.write(`${JSON.stringify(report)}\n`);
