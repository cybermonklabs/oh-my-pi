import { Database } from "bun:sqlite";
import { installSqliteLockShim } from "@oh-my-pi/pi-natives/sqlite-locks";

const [file, family, mode] = process.argv.slice(2);
if (!file || (family !== "posix" && family !== "ofd")) throw new Error("Expected the database path and lock family");
if (family === "ofd" && !installSqliteLockShim()) throw new Error("Could not install the OFD shim in the lock holder");
const db = new Database(file);
try {
	if (mode === "empty") {
		db.run("BEGIN EXCLUSIVE");
	} else {
		db.run("PRAGMA journal_mode = WAL");
		db.run("CREATE TABLE entries (value TEXT NOT NULL)");
		db.prepare("INSERT INTO entries VALUES (?)").run("live");
	}
	console.log("ready");
	// Keep the real connection open until the writer has checked its result.
	await new Response(Bun.stdin.stream()).text();
} finally {
	db.close();
}
