/**
 * A subagent worker thread that opens each session file `$OMP_TEST_OPEN_ROOT/files.json` lists the way a revive in a
 * worker does (`SessionManager.open(file, undefined, undefined, ...)`, as in persisted-revive.ts), and closes it. Then
 * it writes what it opened to `$OMP_TEST_OPEN_ROOT/opened.json` (each file's entry count, or the error) and says
 * `opened` on stdout. It starts once the worker handled its init, so it has the exit records folder of its main thread.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parentPort } from "node:worker_threads";
import { SessionManager } from "../../src/session/session-manager";

const root = process.env.OMP_TEST_OPEN_ROOT ?? "";

async function openAll(): Promise<void> {
	const files = JSON.parse(fs.readFileSync(path.join(root, "files.json"), "utf8")) as string[];
	const opened: Record<string, number | string> = {};
	for (const file of files) {
		try {
			const manager = await SessionManager.open(file, undefined, undefined, {
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			opened[file] = manager.getEntries().length;
			await manager.close();
		} catch (error) {
			opened[file] = `error: ${String(error)}`;
		}
	}
	fs.writeFileSync(path.join(root, "opened.json"), JSON.stringify(opened));
	process.stdout.write("opened\n");
}

// Registered after the entry's listener, so the entry handled the init when the timer runs.
parentPort?.on("message", (message: unknown) => {
	if (typeof message === "object" && message !== null && Reflect.get(message, "type") === "subagent-worker-init")
		setTimeout(() => void openAll(), 0);
});
