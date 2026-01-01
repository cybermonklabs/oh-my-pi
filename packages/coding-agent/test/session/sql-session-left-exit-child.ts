/**
 * A process for `sql-session-close-left.test.ts` that ends as `omp -p` does: an `AgentSession` on one
 * `SqlSessionStorage` with claims is disposed, then `postmortem.quit(0)` ends the process. Before that the session
 * goes on as `scenario` says (`plain`: it stays where it is; `new`, `fork`: it goes on in another session;
 * `switch`: it switches to a second file), the store gives any left session's claim back, and a subagent of the
 * first session queues its transcript, whose transaction the database answers only after `delayMs`. argv[2] is a
 * JSON `{ dsn, table, leaseTable, dir, delayMs, workerId, scenario?, setBoundMs? }`; `setBoundMs` sets the close
 * bound from code at load, as a module that sets it at load would, so a run can show the environment winning over
 * it. Prints the transcript's path before the dispose.
 */
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager, setSessionCloseDrainBoundMs } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { postmortem } from "@oh-my-pi/pi-utils";
import { gatedClient, leaseClient, STILL, transcript } from "./sql-session-lease-fixture";

postmortem.installProcessHandlers();
const {
	dsn,
	table,
	leaseTable,
	dir,
	delayMs,
	workerId,
	scenario = "new",
	setBoundMs,
} = JSON.parse(process.argv[2] ?? "{}") as {
	dsn: string;
	table: string;
	leaseTable: string;
	dir: string;
	delayMs: number;
	workerId: string;
	scenario?: "plain" | "new" | "fork" | "switch";
	setBoundMs?: number;
};
if (setBoundMs !== undefined) setSessionCloseDrainBoundMs(setBoundMs);

const sessions = path.join(dir, "sessions");
const left = path.join(sessions, "2026-12-28T00-00-00-000Z_01a2f000-0000-7000-8000-0000000000e1.jsonl");
const worker = path.join(left.slice(0, -".jsonl".length), "Worker.jsonl");
// The gate matches the subagent transcript's own statements, which carry its path among their values.
const gate = gatedClient(
	leaseClient(dsn),
	(_query, values) => (values ?? []).some(value => value === worker),
	"before",
);
const storage = await SqlSessionStorage.create({ client: gate.client, table, leaseTable, claims: true, lease: STILL });
await storage.refresh();
const sessionManager = await SessionManager.open(left, sessions, storage, {
	initialCwd: dir,
	suppressBreadcrumb: true,
});
sessionManager.appendMessage({ role: "user", content: "a question", timestamp: Date.now() });
await sessionManager.ensureOnDisk();
await sessionManager.flush();

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected built-in anthropic model to exist");
const session = new AgentSession({
	agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] }, convertToLlm }),
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry: new ModelRegistry(await AuthStorage.create(path.join(dir, "auth.db"))),
});
switch (scenario) {
	case "plain":
		// The session stays where it is: the subagent's write is under the file this close holds.
		break;
	case "new":
		if (!(await session.newSession())) throw new Error("the session did not go on in a new one");
		break;
	case "fork":
		if (!(await session.fork())) throw new Error("the session did not fork");
		break;
	case "switch": {
		const second = path.join(sessions, "2026-12-28T00-00-00-000Z_01a2f000-0000-7000-8000-0000000000e4.jsonl");
		await storage.writeText(second, transcript("01a2f000-0000-7000-8000-0000000000e4", "the second session"));
		await storage.drain();
		await sessionManager.setSessionFile(second);
		break;
	}
}
// Every write and every claim release has settled: only what is queued below is still to land.
await storage.drain();
gate.close();
storage.writeTextSync(worker, transcript(workerId, "the subagent's last line"));
await gate.paused();
setTimeout(() => gate.open(), delayMs);
await Bun.write(Bun.stdout, `${worker}\n`);
await session.dispose();
await postmortem.quit(0);
