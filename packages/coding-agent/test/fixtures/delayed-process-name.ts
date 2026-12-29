// `@oh-my-pi/pi-utils/process-name` as the worker dispatcher sees it under the preload in
// delay-generic-process-name.ts; helpers import the real module through `@oh-my-pi/pi-utils`, so
// every call into this module is the dispatcher's generic write. It holds that import until the
// process has the helper's final name (`/proc/self/comm` equals PI_TEST_HELPER_NAME; any other
// name beginning `omp ` may be an intermediate one), and after the real setter returns it publishes
// the file PI_TEST_GENERIC_NAME_MARKER names: a test that waits for the file samples the name after
// the generic write. It wraps both setters, so the same test runs against a dispatcher that calls
// either.
import * as fs from "node:fs";
import * as real from "../../../utils/src/process-name";

const helperName = process.env.PI_TEST_HELPER_NAME;
if (!helperName) throw new Error("PI_TEST_HELPER_NAME names the helper's final name");

/** Whether the helper named itself before the dispatcher's import settled; tests require "named". */
let waited: "named" | "timeout" = "named";
// The test sets the wait (PI_TEST_HELPER_NAME_WAIT_MS) and waits longer for the marker.
const deadline = Date.now() + Number(process.env.PI_TEST_HELPER_NAME_WAIT_MS ?? "15000");
while (fs.readFileSync("/proc/self/comm", "utf8").trim() !== helperName) {
	if (Date.now() > deadline) {
		waited = "timeout";
		break;
	}
	await Bun.sleep(10);
}

function marked(setter: string, write: ((name: string) => void) | undefined): (name: string) => void {
	return name => {
		// `wrote` is false when the dispatcher called a setter this module does not have.
		write?.(name);
		const marker = process.env.PI_TEST_GENERIC_NAME_MARKER;
		if (!marker) return;
		// Published whole: a reader never sees a partly written marker. `thread` is the kernel name of
		// the thread that made the generic write, read after it.
		const thread = fs.readFileSync("/proc/thread-self/comm", "utf8").trim();
		fs.writeFileSync(`${marker}.tmp`, JSON.stringify({ waited, setter, name, wrote: write !== undefined, thread }));
		fs.renameSync(`${marker}.tmp`, marker);
	};
}

export const setProcessName = marked("setProcessName", real.setProcessName);
// Absent from a module that predates it: the dispatcher of that tree calls `setProcessName`.
export const setDefaultProcessName = marked(
	"setDefaultProcessName",
	"setDefaultProcessName" in real ? real.setDefaultProcessName : undefined,
);
