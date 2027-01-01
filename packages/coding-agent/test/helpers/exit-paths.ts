/**
 * Fixtures for host processes that exit while a bounded run is in flight.
 */
import * as path from "node:path";

/**
 * Host statements that press Ctrl-C while omp's shutdown is in progress: the input controller's emergency exit,
 * which leaves through `postmortem.exitProcess(130)` without the `exit` event or the cleanup pass. The statements load
 * the controller when they run, so a host that takes another exit path does not load it.
 */
export const CTRL_C_DURING_SHUTDOWN = `{
	const { InputController } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/modes/controllers/input-controller"))});
	new InputController({ isShuttingDown: true, sessionManager: { flushSync() {} } }).handleCtrlC();
}`;
