import * as path from "node:path";
import { AutoresearchStorage } from "../../src/autoresearch/storage";
import { Settings } from "../../src/config/settings";
import { prepareEvalSource } from "../../src/eval/input";
import { observeLinuxRecordLocks } from "./linux-record-locks";

const [mode, cwd] = process.argv.slice(2);
if (!cwd) throw new Error("expected test directory");
const dbPath = path.join(cwd, "store.db");
const store = new AutoresearchStorage(dbPath, cwd);
try {
	if (mode === "unshimmed-open") throw new Error("product SQLite store opened without the shim");
	const paths = [dbPath, `${dbPath}-shm`];
	const before = await observeLinuxRecordLocks(...paths);
	const result = await prepareEvalSource(
		{ language: "js", code: "%load store.db" },
		{
			cwd,
			settings: Settings.isolated(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		},
	);
	const after = await observeLinuxRecordLocks(...paths);
	console.log(JSON.stringify({ before, after, read: result.code.startsWith("SQLite format 3\0") }));
} finally {
	store.close();
}
