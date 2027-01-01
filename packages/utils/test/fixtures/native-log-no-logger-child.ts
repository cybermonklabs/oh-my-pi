/**
 * Child process of `native-log-no-logger.test.ts` and `native-log-stderr-pipe.test.ts`: a host of
 * the native addon that registers no native log sink, as `omp zsh|bash|sh` is (it imports
 * `@oh-my-pi/pi-natives` alone). Each mode makes fontdb log once through the addon's first
 * `resolveSnapcompactFont` call (`native-log-env.ts`), writes a stderr control line (the same-run
 * control that the test reads this process's stderr), and prints a JSON report.
 *
 * argv: `<mode> <log directory>`
 * - `natives-only`: the main thread imports the addon alone, makes the call, and exits with
 *   `process.exit`, which runs the `exit` event.
 * - `natives-only-really-exit`: the same, ending with `process.reallyExit`, which skips the `exit`
 *   event: only the addon's own exit hook is left to write the record.
 * - `natives-only-full-stderr`: `natives-only` with no stderr control line, for a stderr the test
 *   keeps full: the report is the last thing written before the exit.
 * - `worker-only`: the main thread loads no addon; a worker thread imports the addon alone and
 *   makes the call, then both exit.
 * - `natives-then-utils`: the control. As `natives-only`, then `@oh-my-pi/pi-utils` is imported
 *   with a file transport before the exit, so its logger takes the record.
 */
import * as fs from "node:fs";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

const CONTROL_LINE = "native-log-no-logger control";

async function loadFonts(): Promise<boolean> {
	// Dynamic on purpose: in `worker-only` the main thread must not load the addon at all.
	const natives = await import("@oh-my-pi/pi-natives");
	await natives.resolveSnapcompactFont("A");
	return true;
}

if (!isMainThread) {
	parentPort?.postMessage(await loadFonts());
} else {
	const [mode, logDir] = process.argv.slice(2);
	if (!mode || !logDir) throw new Error("usage: native-log-no-logger-child.ts <mode> <log directory>");
	const report: Record<string, unknown> = { mode };
	if (mode === "worker-only") {
		const worker = new Worker(new URL(import.meta.url));
		worker.on("message", value => {
			report.resolved = value;
		});
		const exited = Promise.withResolvers<number>();
		worker.once("error", exited.reject);
		worker.once("exit", exited.resolve);
		report.workerExit = await exited.promise;
	} else {
		report.resolved = await loadFonts();
	}
	// The record's drain would run on a later turn; nothing takes it in these hosts.
	await Bun.sleep(300);
	if (mode === "natives-then-utils") {
		// Dynamic on purpose: the control loads the logger only at the end.
		const { logger } = await import("../../src/index");
		logger.setTransports({ file: logDir });
	}
	if (mode !== "natives-only-full-stderr") fs.writeSync(2, `${CONTROL_LINE}\n`);
	fs.writeSync(1, `${JSON.stringify(report)}\n`);
	switch (mode) {
		case "natives-only-really-exit":
			process.reallyExit(0);
			break;
		case "natives-only":
		case "natives-only-full-stderr":
		case "natives-then-utils":
		case "worker-only":
			process.exit(0);
			break;
		default:
			throw new Error(`unknown mode ${mode}`);
	}
}
