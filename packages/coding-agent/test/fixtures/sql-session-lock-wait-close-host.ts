/**
 * Child process whose only work left is `close()` of a session behind a lock of its lease row. `OMP_LOCK_WAIT_HOST`
 * holds the JSON config. It resumes the session at `file` as its owner, writes `<signal>.ready` and waits for `signal`,
 * by when the parent holds the lease row locked. It then appends `text`, closes the session, and prints `closed`. The
 * module does not await `main()`: Bun keeps a process alive while a top-level await is pending, which would hold it for
 * the close whatever the session's own wait does.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

interface HostConfig {
	url: string;
	table: string;
	leaseTable: string;
	file: string;
	signal: string;
	text: string;
}

async function main(): Promise<void> {
	const config = JSON.parse(process.env.OMP_LOCK_WAIT_HOST ?? "") as HostConfig;
	const client = new SQL(config.url);
	const storage = await SqlSessionStorage.create({
		client,
		table: config.table,
		leaseTable: config.leaseTable,
		claims: true,
		lease: { expiryMs: 600_000, heartbeatMs: 300_000 },
	});
	await storage.refresh();
	const manager = await SessionManager.open(config.file, path.dirname(config.file), storage, {
		suppressBreadcrumb: true,
	});
	await manager.claimOpenedSession({});
	await manager.flush();
	await Bun.write(`${config.signal}.ready`, "");
	while (!fs.existsSync(config.signal)) await Bun.sleep(20);
	manager.appendMessage({ role: "user", content: config.text, timestamp: Date.now() });
	await manager.close();
	console.log("closed");
	await client.end();
}

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
