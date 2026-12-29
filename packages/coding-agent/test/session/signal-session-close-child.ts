// The SIGTERM case driven END TO END through a real AgentSession:
// signal -> postmortem pass -> createSessionTeardown -> AgentSession.dispose() -> SessionManager.close().
// Wired exactly as modes/interactive-mode.ts:2552 wires it, with no direct close() call anywhere.
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSessionTeardown } from "@oh-my-pi/pi-coding-agent/modes/session-teardown";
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
const manager = await SessionManager.open(own, undefined, storage, { initialCwd: dir, suppressBreadcrumb: true });

const model = getBundledModel("anthropic", "claude-sonnet-4-5") ?? getBundledModel("anthropic", "claude-opus-5-5");
if (!model) throw new Error("no bundled model");
const session = new AgentSession({
	agent: new Agent({ initialState: { model, systemPrompt: ["probe"], tools: [], messages: [] } }),
	sessionManager: manager,
	settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
	modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
});

const reports: string[] = [];
logger.registerLogSink(event => {
	if (event.level === "warn" || event.level === "error") reports.push(event.message);
});
manager.onPersistenceError(error => reports.push(error.message));

storage.writeTextSync(worker, transcript(workerId, lateLine, dir));
await backend.issued.promise;

const teardown = createSessionTeardown({
	getDraftText: () => "",
	beginDispose: () => {
		setTimeout(() => backend.release(), 1500);
		session.beginDispose();
	},
	saveDraft: async () => undefined,
	disposeSession: async reason => {
		await session.dispose({ reason });
		fs.writeFileSync(
			path.join(dir, "closed"),
			JSON.stringify({ reason: String(reason), beforeCommit: !fs.existsSync(path.join(dir, "witness")), reports }),
		);
	},
});
postmortem.register("session-teardown", reason => teardown(reason));
postmortem.installProcessHandlers();
fs.writeSync(1, "ready\n");
await new Promise<never>(() => {});
