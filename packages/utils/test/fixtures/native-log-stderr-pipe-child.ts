/**
 * Child process of `native-log-stderr-pipe.test.ts`. Its stderr is a pipe the test filled to the
 * brim and does not read yet. fontdb logs once per file the test's `FONTCONFIG_FILE` names, through
 * the addon's first `resolveSnapcompactFont` call (`native-log-env.ts`).
 *
 * argv: `<mode> <log directory>`
 * - `open`: the control. The native log is open, so the record goes to the log file.
 * - `closed`: `__ompCloseNativeLog()` first, as the process's last flush does, so the record goes
 *   to stderr.
 * - `closed-flood`: as `closed`, with as many records as the test made files.
 * - `closed-exit`: as `closed`, then the process exits at once, its stderr still full.
 * - `closed-hard-exit`: as `closed-exit`, ending through postmortem's `exitProcess(0)`, as the
 *   signal and fatal handlers do: its exit skips the `exit` event.
 * - `refused`: the native log is open, but after the control record the log file refuses every
 *   record (its path is a directory), so omp's logger writes the record to stderr itself.
 * - `refused-exit`: as `refused`, then the process exits at once, its stderr still full.
 *
 * It writes `ready` before the call and a JSON line once the call returned and a logger flush took
 * its records. Every mode but the `-exit` ones then stays alive until the test writes a line to its
 * stdin: a line the stderr path still holds dies with the process.
 *
 * New exports are reached through the namespace, so the file also loads where they do not exist.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { localDay } from "../../src/dirs";
import { logger, postmortem } from "../../src/index";

const [mode, logDir] = process.argv.slice(2);
if (!mode || !logDir) throw new Error("usage: native-log-stderr-pipe-child.ts <mode> <log directory>");
const CONTROL_MESSAGE = "native-log-stderr-pipe control record";

logger.setTransports({ file: logDir });
logger.warn(CONTROL_MESSAGE);
if (mode.startsWith("refused")) {
	// A directory where the log file would be: the file sink takes no record from now on.
	const blocked = path.join(logDir, "blocked");
	fs.mkdirSync(path.join(blocked, `omp.${localDay(new Date())}.${process.pid}.log`), { recursive: true });
	logger.setTransports({ file: blocked });
}
// An addon from before the native log existed has nothing to close (this reads undefined); the
// rows then read so.
const close = natives.__ompCloseNativeLog as typeof natives.__ompCloseNativeLog | undefined;
if (mode.startsWith("closed")) close?.();
fs.writeSync(1, "ready\n");
const face = await natives.resolveSnapcompactFont("A");
logger.flush();
fs.writeSync(1, `${JSON.stringify({ resolved: face === null || typeof face === "number" })}\n`);
if (!mode.endsWith("-exit")) await Bun.stdin.stream().getReader().read();
if (mode === "closed-hard-exit") postmortem.exitProcess(0);
process.exit(0);
