/**
 * Start `agent-session-dispose-signal-process.ts` with the native addon's log exports changed before any module
 * reads them, for the exit report rows of `../agent-session-dispose-signal.test.ts`:
 *
 * DISPOSE_SIGNAL_NATIVE_LOG=stale: the six native log exports are gone, as from a stale workspace addon built before
 * them (the loader's own exit listener, installed as the addon opens, still has the real one). The log bridge cannot
 * register, and no stderr queue takes an exit line.
 * DISPOSE_SIGNAL_NATIVE_LOG=sink-fail: registering the log sink throws. The log bridge cannot register; the stderr
 * queue works.
 *
 * The logger writes to DISPOSE_SIGNAL_LOG_DIR from the start, so the log file holds the bridge's note that it is
 * unavailable. Writes `NATIVE-LOG-PROBE <mode>` to stdout once the exports are changed and the bridge is absent.
 */
import * as fs from "node:fs";
import { setTransports } from "@oh-my-pi/pi-utils/logger";
import { loadNative } from "../../../natives/native/loader-state.js";

const NATIVE_LOG_EXPORTS = [
	"__ompCloseNativeLog",
	"__ompFinishNativeLogStderr",
	"__ompNativeLogAtExit",
	"__ompNativeLogWriteStderr",
	"__ompSetNativeLogSink",
	"__ompTakeNativeLogRecords",
];
const mode = process.env.DISPOSE_SIGNAL_NATIVE_LOG;
if (process.env.DISPOSE_SIGNAL_LOG_DIR) setTransports({ file: process.env.DISPOSE_SIGNAL_LOG_DIR });

// The loader opens the addon once and hands every later call the same exports object: the one
// `@oh-my-pi/pi-natives` reads its exports from when it loads below.
const bindings = loadNative();
if (mode === "stale") {
	for (const name of NATIVE_LOG_EXPORTS) {
		if (!Reflect.deleteProperty(bindings, name) || Reflect.has(bindings, name)) {
			throw new Error(`the addon's ${name} could not be removed`);
		}
	}
} else if (mode === "sink-fail") {
	const failingSink = (): never => {
		throw new Error("the log sink could not be registered");
	};
	if (!Reflect.set(bindings, "__ompSetNativeLogSink", failingSink)) {
		throw new Error("the addon's __ompSetNativeLogSink could not be replaced");
	}
} else {
	throw new Error(`unknown DISPOSE_SIGNAL_NATIVE_LOG: ${mode}`);
}

// Both imports are dynamic on purpose: a static import would load `@oh-my-pi/pi-natives`, and try to register the
// bridge, before the change above. The import tried to register the bridge and could not; a second try must fail too.
const { installNativeLogBridge } = await import("@oh-my-pi/pi-utils");
if (installNativeLogBridge()) throw new Error("the native log bridge is installed");
fs.writeSync(1, `NATIVE-LOG-PROBE ${mode}\n`);
await import("./agent-session-dispose-signal-process");
