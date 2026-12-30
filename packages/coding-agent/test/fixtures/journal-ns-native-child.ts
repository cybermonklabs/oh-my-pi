/**
 * A second process for the journal-ns native rows: tries once to take the
 * directory gate (`gate <dir>`) or the record lease (`lease <file> <windowsKey>`)
 * and prints `acquired` or `busy`. It releases what it took before it exits.
 */
import { NsDirectory, NsLease } from "@oh-my-pi/pi-natives";

const [mode, target, windowsKey = ""] = process.argv.slice(2);
if (mode === "gate" && target) {
	const directory = NsDirectory.open(target);
	const acquired = directory.tryLockGate();
	directory.close();
	process.stdout.write(acquired ? "acquired\n" : "busy\n");
} else if (mode === "lease" && target) {
	const lease = NsLease.openExisting(target, windowsKey);
	const acquired = lease.tryLock();
	lease.close();
	process.stdout.write(acquired ? "acquired\n" : "busy\n");
} else {
	process.stderr.write(`usage: journal-ns-native-child.ts gate <dir> | lease <file> <windowsKey>\n`);
	process.exit(2);
}
