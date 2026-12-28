import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner, type BashSessionTransition } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real RPC mode over a session persisted under the test's temp root (argv[2]). After every session transition's commit,
// one step fails with argv[3] as its cause: Bash's hand-over of its writers to the session the transition committed to,
// which completes and then throws. The transition stays committed and reports the failure as the session does.
const root = process.argv[2];
const cause = process.argv[3];
if (!root || root.startsWith("-") || !cause) {
	throw new Error("committed-failure-rpc-agent: expected the temp root and the failure's cause as arguments");
}
process.chdir(root);
const cwd = process.cwd();

const finish = BashRunner.prototype.finishSessionTransition;
BashRunner.prototype.finishSessionTransition = function (
	this: BashRunner,
	transition: BashSessionTransition,
	success: boolean,
): void {
	finish.call(this, transition, success);
	if (success) throw new Error(cause);
};

const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry,
});
await runRpcMode(session);
