import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";

// Throwaway (P2 run): RPC mode over a session another process holds, opened as the CLI opens a resume (the open
// moves it to a sibling), with the move's artifact copy settled before the AgentSession is built.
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
const manager = await SessionManager.open(config.file, path.dirname(config.file), storage, { suppressBreadcrumb: true });
await manager.claimOpenedSession();
const copy = manager.artifactCopy();
if (manager.getSessionFile() === config.file || !copy) throw new Error("the open did not move the held session");
await copy.done;
process.stderr.write(
	`P2 premise: moved=${manager.getSessionFile() !== config.file} copySettled=${copy.settled} stored=${manager.isSessionOnDisk()}\n`,
);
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
