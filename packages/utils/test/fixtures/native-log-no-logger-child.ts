/**
 * Child process of `native-log-no-logger.test.ts`: a host of the native addon that registers no
 * native log sink, as `omp zsh|bash|sh` is (it imports `@oh-my-pi/pi-natives` alone). Each mode
 * makes html-to-markdown-rs log `tracing::warn!(target: "html_to_markdown::convert", "custom
 * element tags detected; ...")` once, writes a stderr control line (the same-run control that the
 * test reads this process's stderr), and prints a JSON report.
 *
 * argv: `<mode> <log directory>`
 * - `natives-only`: the main thread imports the addon alone, converts, and exits with
 *   `process.exit`, which runs the `exit` event.
 * - `natives-only-really-exit`: the same, ending with `process.reallyExit`, which skips the `exit`
 *   event: only the addon's own exit hook is left to write the record.
 * - `worker-only`: the main thread loads no addon; a worker thread imports the addon alone and
 *   converts, then both exit.
 * - `natives-then-utils`: the control. As `natives-only`, then `@oh-my-pi/pi-utils` is imported
 *   with a file transport before the exit, so its logger takes the record.
 */
import * as fs from "node:fs";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

const CONTROL_LINE = "native-log-no-logger control";
const HTML = "<p>before</p><omp-no-logger-widget>inside</omp-no-logger-widget>";

async function convert(): Promise<string> {
	// Dynamic on purpose: in `worker-only` the main thread must not load the addon at all.
	const { htmlToMarkdown } = await import("@oh-my-pi/pi-natives");
	return htmlToMarkdown(HTML);
}

if (!isMainThread) {
	parentPort?.postMessage(await convert());
} else {
	const [mode, logDir] = process.argv.slice(2);
	if (!mode || !logDir) throw new Error("usage: native-log-no-logger-child.ts <mode> <log directory>");
	const report: Record<string, unknown> = { mode };
	if (mode === "worker-only") {
		const worker = new Worker(new URL(import.meta.url));
		worker.on("message", value => {
			report.markdown = value;
		});
		const exited = Promise.withResolvers<number>();
		worker.once("error", exited.reject);
		worker.once("exit", exited.resolve);
		report.workerExit = await exited.promise;
	} else {
		report.markdown = await convert();
	}
	// The record's drain would run on a later turn; nothing takes it in these hosts.
	await Bun.sleep(300);
	if (mode === "natives-then-utils") {
		// Dynamic on purpose: the control loads the logger only at the end.
		const { logger } = await import("../../src/index");
		logger.setTransports({ file: logDir });
	}
	fs.writeSync(2, `${CONTROL_LINE}\n`);
	fs.writeSync(1, `${JSON.stringify(report)}\n`);
	switch (mode) {
		case "natives-only-really-exit":
			process.reallyExit(0);
			break;
		case "natives-only":
		case "natives-then-utils":
		case "worker-only":
			process.exit(0);
			break;
		default:
			throw new Error(`unknown mode ${mode}`);
	}
}
