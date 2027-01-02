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

// Real RPC mode over a session whose only model, Sonnet, is at its usage reserve under the `fail-closed` reserve
// policy: the usage check refuses every turn. A request that reached the model would answer `SENT_ANSWER`.
// The root arrives as argv so storage can never land in an inherited cwd such as the repo checkout.
const root = process.argv[2];
if (!root || root.startsWith("-"))
	throw new Error("usage-refusal-rpc-agent: expected the temp root as the first argument");
process.chdir(root);
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
authStorage.health.model = async () => ({
	state: "reserve",
	accounts: [{ credentialId: 1, credentialType: "oauth", selected: true, state: "reserve" }],
});
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const session = new AgentSession({
	agent: new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		streamFn: createMockModel({ handler: () => ({ content: ["SENT_ANSWER"] }) }).stream,
	}),
	sessionManager: SessionManager.inMemory(cwd),
	settings: Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"retry.usageAwareFallback": true,
		"retry.usageReservePolicy": "fail-closed",
	}),
	modelRegistry,
});
await runRpcMode(session);
