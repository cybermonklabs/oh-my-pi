// Worker body for restore.test.ts: runs `restoreSession` off the test's thread, so a walk that never ends spins here
// and the test's deadline still fails that test by name. The parent's session manager is the one `restoreParent` gives
// restore, built from the entries the test posts: the parent's file as the restoring process reads it, its activation
// last. What restore writes (its reactivation records) is not read back, as with `restoreParent`. The job manager is a
// stub: relaunched subagents' jobs are neither registered nor run.
import { spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { logger } from "@oh-my-pi/pi-utils";

declare const self: Worker;

const warn = spyOn(logger, "warn").mockImplementation(() => {});

self.onmessage = async (event: MessageEvent<{ mainFile: string; entries: SessionEntry[]; leafId: string | null }>) => {
	const { mainFile, entries, leafId } = event.data;
	let written = 0;
	try {
		const outcome = await restoreSession({
			sessionManager: {
				getSessionFile: () => mainFile,
				getEntries: () => entries,
				getLeafId: () => leafId,
				appendCustomEntry: () => `restoring-process-${++written}`,
				flush: async () => {},
			},
			asyncJobManager: { register() {} },
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession);
		self.postMessage({ outcome, warnings: warn.mock.calls });
	} catch (error) {
		self.postMessage({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
	}
};
self.postMessage("ready");
