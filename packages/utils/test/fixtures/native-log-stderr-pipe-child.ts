/**
 * Child process of `native-log-stderr-pipe.test.ts`. Its stderr is a pipe the test filled to the
 * brim and does not read yet. html-to-markdown-rs logs `tracing::warn!(target:
 * "html_to_markdown::convert", "custom element tags detected; ...")` once per conversion.
 *
 * argv: `<mode> <log directory> [conversions]`
 * - `open`: the control. The native log is open, so the record goes to the log file.
 * - `closed`: `__ompCloseNativeLog()` first, as the process's last flush does, so the record goes
 *   to stderr.
 * - `closed-flood`: as `closed`, with `[conversions]` conversions at once.
 * - `closed-exit`: as `closed`, then the process exits at once, its stderr still full.
 *
 * It writes `ready` before the conversions and a JSON line once they all returned. Every mode but
 * `closed-exit` then stays alive until the test writes a line to its stdin: a line the stderr
 * path still holds dies with the process.
 */
import * as fs from "node:fs";
import * as natives from "@oh-my-pi/pi-natives";
import { logger } from "../../src/index";

const [mode, logDir, countText] = process.argv.slice(2);
if (!mode || !logDir) throw new Error("usage: native-log-stderr-pipe-child.ts <mode> <log directory> [conversions]");
const CONTROL_MESSAGE = "native-log-stderr-pipe control record";

logger.setTransports({ file: logDir });
logger.warn(CONTROL_MESSAGE);
// An addon from before the native log existed has nothing to close; the rows then read so.
if (mode !== "open" && typeof natives.__ompCloseNativeLog === "function") natives.__ompCloseNativeLog();
fs.writeSync(1, "ready\n");
const count = mode === "closed-flood" ? Number(countText) : 1;
const results = await Promise.all(
	Array.from({ length: count }, () =>
		natives.htmlToMarkdown("<p>before</p><omp-pipe-widget>inside</omp-pipe-widget>"),
	),
);
logger.flush();
fs.writeSync(1, `${JSON.stringify({ converted: results.filter(markdown => markdown.includes("inside")).length })}\n`);
if (mode !== "closed-exit") await Bun.stdin.stream().getReader().read();
process.exit(0);
