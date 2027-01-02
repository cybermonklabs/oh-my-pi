import { attachRestartSupervisor, requestSupervisedRestart } from "../../src/cli/restart-supervisor";
import { setDaemonEnabled } from "../../src/daemon/paths";

// The restart supervisor's child: apply `daemon.enabled: false`, then ask for a restart; the
// replacement reports the OMP_DAEMON it started with.
if (!attachRestartSupervisor()) throw new Error("not started by the restart supervisor");
if (process.argv[2] === "replacement") {
	process.stdout.write(`${JSON.stringify({ replacement: process.env.OMP_DAEMON ?? null })}\n`);
	process.exit(0);
}
setDaemonEnabled(false);
await requestSupervisedRestart([process.execPath, import.meta.path, "replacement"], undefined);
process.exit(0);
