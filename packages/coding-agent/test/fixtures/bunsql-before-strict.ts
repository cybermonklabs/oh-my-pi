import { strictEqual } from "node:assert/strict";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import { Database } from "@oh-my-pi/pi-utils/sqlite-database";

const [, , directory, scheme] = process.argv;
if (!directory || !scheme) throw new Error("expected a temporary directory and SQLite URL scheme");

const dsnFile = path.join(directory, "dsn");
await Bun.write(dsnFile, `${scheme}://${path.join(directory, "sessions.db")}`);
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
