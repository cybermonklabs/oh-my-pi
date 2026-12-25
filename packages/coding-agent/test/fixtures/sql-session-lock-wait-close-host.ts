/**
 * Child process for the test that a lock-wait window keeps a process alive whose only work left is `close()`. It
 * resumes the session at <file> on PostgreSQL with a held claim, writes `<signal>.ready`, and waits for <signal>;
 * by then the parent holds the session's lease row locked. It appends one entry, waits 2.3 s, so the entry's first
 * write has failed with the lock wait and the manager sends it again, then awaits `close()` with nothing else
 * running and prints `closed`. The module does not await `main()`: Bun keeps a process alive while a top-level await
 * is pending, which would hold it for the close whatever the manager's timers do.
 *
 *   sql-session-lock-wait-close-host.ts <url> <table> <lease table> <file> <signal>
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

async function main(): Promise<void> {
	const [url = "", table = "", leaseTable = "", file = "", signal = ""] = process.argv.slice(2);
	const client = new SQL(url);
	const storage = await SqlSessionStorage.create({
		client,
		table,
		leaseTable,
		claims: true,
		lease: { expiryMs: 600_000, heartbeatMs: 300_000 },
	});
	await storage.refresh();
	const manager = await SessionManager.open(file, path.dirname(file), storage, { suppressBreadcrumb: true });
	await manager.claimOpenedSession();
	await manager.flush();
	await Bun.write(`${signal}.ready`, "");
	while (!fs.existsSync(signal)) await Bun.sleep(20);
	manager.appendMessage({ role: "user", content: "closed behind the lock", timestamp: Date.now() });
	await Bun.sleep(2300);
	await manager.close();
	console.log("closed");
	await client.end();
}

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
