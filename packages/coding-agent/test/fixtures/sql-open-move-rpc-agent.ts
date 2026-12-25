import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { pendingArtifactCopyInto } from "@oh-my-pi/pi-coding-agent/session/artifact-copies";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

// RPC mode over a session another process holds on SQL storage, opened as a resume opens it: the open moves it to a
// sibling that the store holds no file for until the session's first write. The move's artifact copy lands before
// the session is built. The test's temp root and the store arrive as argv so storage never lands in an inherited cwd.
const config = JSON.parse(process.argv[2] ?? "{}") as {
	root: string;
	dsn: string;
	table: string;
	leaseTable: string;
	file: string;
};
process.chdir(config.root);
const authStorage = await AuthStorage.create(path.join(config.root, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(config.root, "models.yml"));
const storage = await SqlSessionStorage.create({
	client: new SQL(config.dsn),
	table: config.table,
	leaseTable: config.leaseTable,
	claims: true,
	lease: { expiryMs: 600_000, heartbeatMs: 300_000 },
});
const manager = await SessionManager.open(config.file, path.dirname(config.file), storage, {
	suppressBreadcrumb: true,
});
await manager.claimOpenedSession();
const sibling = manager.getSessionFile();
if (!sibling || sibling === config.file) throw new Error("the open did not move the held session");
await pendingArtifactCopyInto(sibling);
if (await manager.isSessionOnDisk()) throw new Error("the moved session was stored before its first write");
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		streamFn: createMockModel({ responses: [] }).stream,
	}),
	sessionManager: manager,
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
});
await runRpcMode(session);
