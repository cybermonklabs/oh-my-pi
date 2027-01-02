/**
 * A process whose session store is a session storage thread, which then dies as a crash would. It registers the
 * subagent worker pool's own exit hook, as `thread/subagent-worker.ts` does: the pool ends its workers at exit
 * unless a storage thread host is running, because that host's exit coordinator would end them instead. A host
 * that stays "running" after its thread died leaves both disposers skipped and the workers alive.
 *
 * Prints `READY`, then from postmortem's pass `HOST present|none` and `DISPOSED pool` when the pool's hook ran
 * its disposer. A process still running 15 s after the death prints `STILL-ALIVE` and exits 0, which the test
 * reads as the failure. Used by `storage-thread-die-disposer.test.ts`.
 */
import { postmortem } from "@oh-my-pi/pi-utils";
import {
	setStorageThreadWorkerDisposer,
	StorageThreadHost,
	storageThreadHost,
} from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";

const dsn = process.env.STORAGE_THREAD_DSN ?? "";
postmortem.installProcessHandlers();
const host = await StorageThreadHost.start({
	dsn,
	poolMax: 2,
	idleTimeoutSeconds: 20,
	createTable: true,
	source: "OMP_SESSION_SQL_DSN_FILE",
	dsnFile: "(test)",
	openOnFirstUse: false,
});

// The exit coordinator's disposer (`StorageThreadHost.shutdown`), which a death never reaches.
setStorageThreadWorkerDisposer(() => process.stdout.write("DISPOSED exit-coordinator\n"));
// The pool's own exit hook (`thread/subagent-worker.ts`): it stands down while a host runs.
postmortem.register(
	"subagent-worker-pool",
	() => {
		process.stdout.write(`HOST ${storageThreadHost() ? "present" : "none"}\n`);
		if (!storageThreadHost()) process.stdout.write("DISPOSED pool\n");
	},
	{ exitOnly: true },
);

process.stdout.write("READY\n");
host.thread.terminate();
// The death's own path ends this process; this wait only bounds the failure where it does not.
await Bun.sleep(15_000);
process.stdout.write("STILL-ALIVE\n");
process.exit(0);
