/**
 * Makes this thread's file session store refuse, as a full disk does (ENOSPC, an outage), every write under the
 * folder `OMP_TEST_STORE_AWAY_UNDER` names once the file `OMP_TEST_STORE_AWAY_MARKER` names exists. A file is seen
 * by every thread at once, so the main thread and each subagent worker thread lose the store together.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { installFullDisk } from "../helpers/refusing-session-stores";

const marker = process.env.OMP_TEST_STORE_AWAY_MARKER;
const under = process.env.OMP_TEST_STORE_AWAY_UNDER;
if (marker && under) {
	const disk = installFullDisk(fpath => fpath.startsWith(`${under}${path.sep}`));
	Object.defineProperty(disk, "full", { get: () => fs.existsSync(marker) });
}
