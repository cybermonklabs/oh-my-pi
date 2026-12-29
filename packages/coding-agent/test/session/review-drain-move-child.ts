import * as fs from "node:fs";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionLeaseId } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { HeldBackend } from "./held-session-backend";
import { transcript } from "./sql-session-lease-fixture";

const dir = process.argv[2];
const basename = process.argv[3];
const old = path.join(dir, "old", basename);
const destination = path.join(dir, "new");
const oldWorker = path.join(old.slice(0, -6), "Worker.jsonl");
const lateLine = "subagent durable witness";
const id = "01a1f000-0000-7000-8000-0000000000d6";
const workerId = "01a1f000-0000-7000-8000-0000000000d7";
const backend = new HeldBackend((file, body) => file === oldWorker && body.includes(lateLine));
const originalWrite = backend.writeFull.bind(backend);
backend.writeFull = async (file, content) => {
	await originalWrite(file, content);
	if (file === oldWorker && content.includes(lateLine)) fs.writeFileSync(path.join(dir, "witness"), content);
};
const storage = new IndexedSessionStorage(backend);
await storage.initialize();
await storage.writeText(old, transcript(id, "parent writes before move", dir));
const owner = await SessionManager.open(old, undefined, storage, { initialCwd: dir, suppressBreadcrumb: true });
await owner.moveTo(destination, destination);
if (owner.getSessionFile() !== path.join(destination, basename) || backend.files.has(old))
	throw Error("move did not land");
const reports: string[] = [];
logger.registerLogSink(event => {
	if (event.level === "warn" || event.level === "error") reports.push(event.message);
});
owner.onPersistenceError(error => reports.push(error.message));
storage.writeTextSync(oldWorker, transcript(workerId, lateLine, dir));
await backend.issued.promise;
const timer = setTimeout(() => backend.release(), 1500);
await owner.close();
clearTimeout(timer);
fs.writeSync(
	1,
	JSON.stringify({
		// The case is blind to a drain grouped by filename-derived lease when these carry a key: see the test.
		leaseKeys: [old, path.join(destination, basename), oldWorker].map(file => sessionLeaseId(file) ?? null),
		close: "resolved",
		beforeCommit: !fs.existsSync(path.join(dir, "witness")),
		reports,
		left: owner.getLeftSessions(),
	}),
);
process.exit(0);
