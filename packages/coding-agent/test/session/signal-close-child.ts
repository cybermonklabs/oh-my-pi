// A child that accepts a subagent write on a path other than its own, then takes SIGTERM.
// It wires the signal exactly as the modes do: postmortem.installProcessHandlers() plus a
// postmortem.register(...) callback that closes the session manager, which is what
// AgentSession.dispose() does on the interactive and RPC teardown paths.
import * as fs from "node:fs";
import * as path from "node:path";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, postmortem } from "@oh-my-pi/pi-utils";
import { HeldBackend } from "./held-session-backend";
import { transcript } from "./sql-session-lease-fixture";

const dir = process.argv[2];
const own = path.join(dir, "current.jsonl");
const worker = path.join(dir, "current", "Worker.jsonl");
const lateLine = "subagent durable witness";
const id = "01a1f000-0000-7000-8000-0000000000d6";
const workerId = "01a1f000-0000-7000-8000-0000000000d7";

const backend = new HeldBackend((file, body) => file === worker && body.includes(lateLine));
const originalWrite = backend.writeFull.bind(backend);
backend.writeFull = async (file, content) => {
	await originalWrite(file, content);
	if (file === worker && content.includes(lateLine)) fs.writeFileSync(path.join(dir, "witness"), content);
};
const storage = new IndexedSessionStorage(backend);
await storage.initialize();
await storage.writeText(own, transcript(id, "parent before the signal", dir));
const owner = await SessionManager.open(own, undefined, storage, { initialCwd: dir, suppressBreadcrumb: true });

const reports: string[] = [];
logger.registerLogSink(event => {
	if (event.level === "warn" || event.level === "error") reports.push(event.message);
});
owner.onPersistenceError(error => reports.push(error.message));

// The subagent's write is accepted on the worker path and held in the backend.
storage.writeTextSync(worker, transcript(workerId, lateLine, dir));
await backend.issued.promise;
// The gate opens 1.5 s after the signal arrives: a close that waits for the worker path
// sees the write land; a close that does not wait exits before it.
postmortem.register("probe-session-close", async () => {
	setTimeout(() => backend.release(), 1500);
	await owner.close();
	fs.writeFileSync(
		path.join(dir, "closed"),
		JSON.stringify({ beforeCommit: !fs.existsSync(path.join(dir, "witness")), reports }),
	);
});
postmortem.installProcessHandlers();
fs.writeSync(1, "ready\n");
// Stay alive until the signal.
await new Promise<never>(() => {});
