// Worker body for restore.test.ts: runs `restoreSession` off the test's thread, so a walk that never ends spins here
// and the test's deadline still fails that test by name. The parent's session manager is the one the restoring
// process sees (`restoringSessionManager`): the last run's activation and its own, and the reactivation records
// restore writes. The job manager is a stub: relaunched subagents' jobs are neither registered nor run.
import { spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { logger } from "@oh-my-pi/pi-utils";
import { restoringSessionManager } from "../helpers/restoring-session-manager";

declare const self: Worker;

const warn = spyOn(logger, "warn").mockImplementation(() => {});

self.onmessage = async (event: MessageEvent<{ mainFile: string; entries: SessionEntry[]; leafId: string | null }>) => {
	const { mainFile, entries, leafId } = event.data;
	try {
		const outcome = await restoreSession({
			sessionManager: restoringSessionManager(mainFile, entries, leafId),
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
