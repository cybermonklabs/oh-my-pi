/**
 * Another process that holds a session of a SQLite session store, for
 * `sql-sqlite-claims-cross-process.test.ts`. It opens a store on the database
 * the JSON in `argv[2]` names, claiming sessions when `claims` is true, makes a
 * session in `sessionDir` through a session manager and writes one turn to it,
 * answers one JSON line `{ "sessionFile": ... }` on stdout, and keeps the
 * session open until its stdin ends.
 */
import { SessionManager } from "../../src/session/session-manager";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { SQL } from "bun";

interface Config {
	dsn: string;
	table: string;
	leaseTable: string;
	claims: boolean;
	cwd: string;
	sessionDir: string;
}

const config = JSON.parse(process.argv[2] ?? "{}") as Config;
const client = new SQL(config.dsn);
const storage = await SqlSessionStorage.create({
	client,
	table: config.table,
	leaseTable: config.leaseTable,
	claims: config.claims,
});
// SessionManager.create writes synchronously, so the store loads the session directory first.
await storage.refresh();
const manager = SessionManager.create(config.cwd, config.sessionDir, storage);
manager.appendMessage(createAssistantMessage("the holder process's turn"));
await manager.flush();
process.stdout.write(`${JSON.stringify({ sessionFile: manager.getSessionFile() })}\n`);
for await (const _line of console) {
	// Only the end of stdin matters: it ends the hold.
}
await manager.close();
await storage.drain();
await client.end();
process.exit(0);
