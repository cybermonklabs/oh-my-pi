/**
 * Child process of `native-log-bridge.test.ts`. It loads the utils barrel as omp does, points the
 * logger at a known directory, makes a real native call site log, and prints a JSON report.
 *
 * argv: `<mode> <log directory> [wait count]`
 * - `oauth-warn`: one OAuth callback wait whose transaction directory is gone, so the watch on it
 *   fails and `crates/pi-natives/src/oauth_callback/mod.rs` logs `log::warn!("OAuth callback watch
 *   on ... failed, polling instead: ...")`.
 * - `oauth-flood`: the same with `[wait count]` waits at once, while this thread sleeps, so the
 *   native queue overflows before anything drains it.
 * - `oauth-exit`: five such waits while this thread sleeps, then `process.exit` in the same turn:
 *   no drain ever runs, so only the exit flush can write the five records.
 * - `oauth-hard-exit`: the same, ending through postmortem's `exitProcess`, as the signal and
 *   fatal handlers do: its exit skips the `exit` event.
 * - `oauth-exit-broken-file`: `oauth-exit` with a directory where the log file goes, so the file
 *   takes no record; the report says what the file did with the control record.
 * - `oauth-after-close`: `process.exit` first; an `exit` listener registered after the bridge's
 *   starts three waits, so their records are logged after the log's last flush.
 * - `html-tracing`: `htmlToMarkdown` on a custom element, which html-to-markdown-rs reports with
 *   `tracing::warn!(target: "html_to_markdown::convert", "custom element tags detected; ...")`.
 *
 * The environment (HOME, XDG_*, DISPLAY, a PATH with a fake `xdg-mime`) comes from the test.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { htmlToMarkdown, NativeOAuthCallback } from "@oh-my-pi/pi-natives";
import { localDay } from "../../src/dirs";
import { logger, postmortem } from "../../src/index";

const [mode, logDir, countText] = process.argv.slice(2);
if (!mode || !logDir) throw new Error("usage: native-log-child.ts <mode> <log directory> [wait count]");
const SCHEME = "omp-log-bridge-probe";
const CONTROL_MESSAGE = "native-log-bridge control record";
const report: Record<string, unknown> = { mode };

if (mode === "oauth-exit-broken-file") {
	// The name the file sink opens: a directory there makes every write to the log file fail.
	fs.mkdirSync(path.join(logDir, `omp.${localDay(new Date())}.${process.pid}.log`));
}
logger.registerLogSink(event => {
	if (event.message === CONTROL_MESSAGE) report.controlFile = event.file;
});
logger.setTransports({ file: logDir });
// The same-run control: a TS record lands in the file the native records are looked for in.
logger.warn(CONTROL_MESSAGE);

/** A started receiver whose transaction directory is gone, so each wait's watch on it fails. */
async function receiverWithoutTransaction(): Promise<NativeOAuthCallback | undefined> {
	const receiver = new NativeOAuthCallback({ scheme: SCHEME });
	report.started = await receiver.start();
	if (!report.started) return undefined;
	const root = path.join(process.env.HOME ?? "", ".omp", "oauth", "native", "linux", SCHEME);
	const transactions = fs.readdirSync(root).filter(name => name !== "lease" && name !== "registration.json");
	report.transactions = transactions.length;
	for (const name of transactions) fs.rmSync(path.join(root, name), { recursive: true, force: true });
	return receiver;
}

async function failWatches(count: number, timeoutMs: number, blockMs: number): Promise<void> {
	const receiver = await receiverWithoutTransaction();
	if (!receiver) return;
	const waits = Array.from({ length: count }, () => receiver.waitForCallback(timeoutMs));
	// While this thread sleeps it drains nothing: every wait logs into the native queue.
	if (blockMs > 0) Bun.sleepSync(blockMs);
	const settled = await Promise.allSettled(waits);
	report.waits = settled.length;
	report.rejected = settled.filter(result => result.status === "rejected").length;
	try {
		await receiver.dispose();
	} catch (error) {
		report.disposeError = String(error);
	}
}

/**
 * Five waits whose watches fail while this thread sleeps, then `exit` in the same synchronous
 * run: no event loop turn comes between, so no drain runs and the records are still queued.
 */
async function exitWithFiveQueuedRecords(exit: () => void): Promise<void> {
	const receiver = await receiverWithoutTransaction();
	for (let index = 0; receiver && index < 5; index++) receiver.waitForCallback(10_000).catch(() => undefined);
	Bun.sleepSync(1500);
	report.logPath = logger.activeLogPath();
	fs.writeSync(1, `${JSON.stringify(report)}\n`);
	exit();
}

if (mode === "oauth-exit" || mode === "oauth-exit-broken-file") {
	await exitWithFiveQueuedRecords(() => process.exit(0));
}

if (mode === "oauth-hard-exit") {
	await exitWithFiveQueuedRecords(() => postmortem.exitProcess(0));
}

if (mode === "oauth-after-close") {
	const receiver = await receiverWithoutTransaction();
	// Registered after the bridge's own listener, so this runs after the log's last flush.
	process.on("exit", () => {
		for (let index = 0; receiver && index < 3; index++) receiver.waitForCallback(10_000).catch(() => undefined);
		Bun.sleepSync(1500);
		report.logPath = logger.activeLogPath();
		fs.writeSync(1, `${JSON.stringify(report)}\n`);
	});
	process.exit(0);
}

switch (mode) {
	case "oauth-warn":
		await failWatches(1, 500, 0);
		break;
	case "oauth-flood":
		await failWatches(Number(countText), 6000, 2500);
		break;
	case "html-tracing":
		report.markdown = await htmlToMarkdown("<p>before</p><omp-probe-widget>inside</omp-probe-widget>");
		break;
	default:
		throw new Error(`unknown mode ${mode}`);
}

// A drain queued by the last native record runs on a later turn of the event loop.
await Bun.sleep(500);
logger.flush();
report.logPath = logger.activeLogPath();
process.stdout.write(`${JSON.stringify(report)}\n`);
