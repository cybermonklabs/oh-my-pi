/**
 * Child process for the warning test of test/session/cold-entries-memory-store.test.ts. The warning that no
 * older-entry store file can be made is logged once per process, so in the test's own process a test file that ran
 * before it may have logged it already; here the first resume is the process's first chance to. Takes the directory
 * that stands for `os.tmpdir()` and a session file whose compaction leaves entries before its cut, resumes the session
 * twice, and prints, as JSON, whether each resume kept its older bodies in memory and the warnings logged
 * ({@link ColdMemoryWarningProbeResult}).
 */
import { spyOn } from "bun:test";
import * as os from "node:os";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";

/** What the probe prints: whether each resume kept its older bodies in memory, and each warning with its context. */
export interface ColdMemoryWarningProbeResult {
	storeInMemory: boolean[];
	warnings: { message: string; context: string }[];
}

const [tmp, file] = process.argv.slice(2);
if (!tmp || !file) throw new Error("usage: cold-memory-warning-probe.ts <tmp> <session>");
spyOn(os, "tmpdir").mockReturnValue(tmp);
const warnings: ColdMemoryWarningProbeResult["warnings"] = [];
spyOn(logger, "warn").mockImplementation((message, context) => {
	warnings.push({ message: String(message), context: JSON.stringify(context ?? null) });
});

const storeInMemory: boolean[] = [];
for (let resume = 0; resume < 2; resume++) {
	const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
	storeInMemory.push(manager.coldStoreStats().storeInMemory);
	await manager.close();
}

const result: ColdMemoryWarningProbeResult = { storeInMemory, warnings };
process.stdout.write(JSON.stringify(result));
