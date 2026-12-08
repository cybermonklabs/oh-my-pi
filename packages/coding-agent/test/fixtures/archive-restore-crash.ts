import { spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { restoreArchivedSession } from "../../src/session/session-archive";

const [archiveFile, agentDir, trigger] = process.argv.slice(2);
if (!archiveFile || !agentDir || !trigger || !process.send) {
	throw new Error("Missing restore crash fixture arguments or IPC");
}

// Keep this real consumer alive at the copy boundary until its owner SIGKILLs
// it. No catch/finally in the restore is allowed to repair the interrupted mode.
process.on("message", () => {});
const copyFile = fs.copyFile.bind(fs);
spyOn(fs, "copyFile").mockImplementation(async (source, destination, flags) => {
	if (String(source) === trigger) {
		process.send!({ pid: process.pid, destination: String(destination) });
		await Promise.withResolvers<never>().promise;
	}
	return copyFile(source, destination, flags);
});

const restored = await restoreArchivedSession(archiveFile, agentDir);
throw new Error(`Restore finished without reaching the crash barrier: ${JSON.stringify(restored)}`);
