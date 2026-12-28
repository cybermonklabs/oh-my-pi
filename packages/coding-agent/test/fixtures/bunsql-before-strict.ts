import { SQL } from "bun";
import { strictEqual } from "node:assert/strict";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { Database, requireSqliteLocksForDsn } from "@oh-my-pi/pi-utils/sqlite-database";

const [, , directory, scheme, mode] = process.argv;
if (!directory || !scheme) throw new Error("expected a temporary directory and SQLite URL scheme");

const dsn = `${scheme}://${path.join(directory, "sessions.db")}`;
if (mode === "direct") {
	requireSqliteLocksForDsn(dsn);
	const first = new SQL(dsn);
	await first`CREATE TABLE entries (value TEXT)`;
	await first`INSERT INTO entries VALUES ('first')`;
	new Database(":memory:").close();
	const second = new SQL(dsn);
	const [entry] = await second`SELECT value FROM entries`;
	strictEqual(entry?.value, "first");
	await Promise.all([first.close(), second.close()]);
} else {
	const dsnFile = path.join(directory, "dsn");
	await Bun.write(dsnFile, dsn);
	const input = {
		settings: Settings.isolated(),
		env: { OMP_SESSION_STORAGE: "sql", OMP_SESSION_SQL_DSN_FILE: dsnFile },
	};
	const first = await resolveSessionStorage(input);
	const sessionDir = "/sessions/project";
	const session = `${sessionDir}/a.jsonl`;
	const text = '{"type":"session","id":"a"}\n';
	await first.load?.({ dirs: [sessionDir] });
	first.writeTextSync(session, text);
	await first.drain();

	// A later guarded open must not leave the original session client on legacy locks.
	new Database(":memory:").close();
	const second = await resolveSessionStorage(input);
	strictEqual(await second.readText(session), text);
}
