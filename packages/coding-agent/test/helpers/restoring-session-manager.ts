import { SESSION_ACTIVATION_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

/** A parent session's manager as `omp --restore` reads and writes it ({@link restoringSessionManager}). */
export interface RestoringSessionManager {
	getSessionFile(): string;
	getEntries(): SessionEntry[];
	getLeafId(): string | null;
	appendCustomEntry(customType: string, data?: unknown): string;
	flush(): Promise<void>;
}

/**
 * The parent's session manager as the process that restores it sees it: `entries`, then the activation that
 * process records as it starts (`main.ts`), at the leaf. Unless `entries` hold an activation of their own, they
 * are the last run's whole history, its activation before them all (`lastRun: true`), or an older omp's, which
 * records none (`lastRun: false`). What restore writes (its reactivation records) joins them. The restoring
 * process starts after every write of the run before it, so its records are stamped a millisecond past the
 * clock, which a test may hold still.
 */
export function restoringSessionManager(
	sessionFile: string,
	entries: readonly SessionEntry[],
	leafId: string | null,
	lastRun = true,
): RestoringSessionManager {
	const all: SessionEntry[] = [];
	const ownActivation = entries.some(
		entry => entry.type === "custom" && entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE,
	);
	if (lastRun && !ownActivation) {
		all.push({
			type: "custom",
			customType: SESSION_ACTIVATION_CUSTOM_TYPE,
			id: "last-run-activation",
			parentId: null,
			timestamp: new Date(0).toISOString(),
		});
	}
	all.push(...entries);
	let leaf = leafId;
	const manager: RestoringSessionManager = {
		getSessionFile: () => sessionFile,
		getEntries: () => all,
		getLeafId: () => leaf,
		appendCustomEntry: (customType: string, data?: unknown): string => {
			const id = `restoring-process-${all.length}`;
			const timestamp = new Date(Date.now() + 1).toISOString();
			all.push({ type: "custom", customType, data, id, parentId: leaf, timestamp });
			leaf = id;
			return id;
		},
		flush: async () => {},
	};
	manager.appendCustomEntry(SESSION_ACTIVATION_CUSTOM_TYPE);
	return manager;
}
