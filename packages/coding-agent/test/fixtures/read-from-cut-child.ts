/**
 * Started by resume-whole-open.test.ts with `PI_SESSION_READ_FROM_CUT=1`, once as a test child and once as production
 * (no `PI_TEST_RUNTIME` marker; this file is no test entrypoint). It opens the session file named on its command line
 * and prints, as one line, whether the open read the whole session.
 */
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils";

const file = process.argv[2];
if (!file) throw new Error("usage: read-from-cut-child.ts <session file>");
const manager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
	suppressBreadcrumb: true,
});
console.log(
	`OPEN ${JSON.stringify({
		testRuntime: isBunTestRuntime(),
		readFromCut: SessionManager.readFromCut,
		whole: manager.isHistoryLoaded(),
		partialLoads: SessionManager.transcriptLoads.partial,
	})}`,
);
await manager.close();
process.exit(0);
