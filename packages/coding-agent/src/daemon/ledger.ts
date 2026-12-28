import * as fs from "node:fs";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { isSameManagedProcess } from "./children";
import { daemonDbPath } from "./paths";
import { DAEMON_TCP_ENV } from "./protocol";
import { readStoredUnits } from "./store";

export type DaemonLedgerReading = { readable: true; liveProjectUnits: number } | { readable: false; reason: string };

/** Open the daemon's current store read-only and report unreadable state to the caller. */
export function readDaemonLedger(): DaemonLedgerReading {
	try {
		const dbPath = daemonDbPath();
		if (!fs.statSync(dbPath, { throwIfNoEntry: false })) {
			return process.env[DAEMON_TCP_ENV]?.trim()
				? { readable: false, reason: "daemon state unreadable: remote daemon" }
				: { readable: true, liveProjectUnits: 0 };
		}

		let liveProjectUnits = 0;
		for (const { kind, scope, snapshot, pid, pidStartedAt } of readStoredUnits(dbPath, "throw")) {
			if (kind !== "proc" || scope.kind !== "project") continue;
			if (snapshot.state === "exited" || snapshot.state === "failed") continue;
			// The launch row and a scheduled restart are pending before either has a PID. A PID counts
			// while it is the process the daemon recorded: by its kernel start mark, as the daemon's own
			// restore decides, or by start time for a row written before marks.
			if (pid === undefined || isSameManagedProcess(pid, pidStartedAt, snapshot.processStart)) liveProjectUnits++;
		}
		return { readable: true, liveProjectUnits };
	} catch (error) {
		const cause = errorMessage(error).split("\n", 1)[0]?.slice(0, 160) || "unknown error";
		return { readable: false, reason: `daemon state unreadable: ${cause}` };
	}
}
