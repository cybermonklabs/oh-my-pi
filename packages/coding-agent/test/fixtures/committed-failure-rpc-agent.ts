import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcUserInputGate, runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner, type BashSessionTransition } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SessionHandoff } from "@oh-my-pi/pi-coding-agent/session/session-handoff";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real RPC mode over a session persisted under the test's temp root (argv[2]). One step after a transition's commit
// fails with argv[3] as its cause; argv[4] names the step:
// - `bash`: Bash's hand-over of its writers to the session every transition committed to, which completes and then
//   throws.
// - `model-record`: the journal record of a model the session switches to, other than its startup model.
// - `handoff-install`: the first install of the conversation a handoff rebuilt after appending its compaction. The
//   handoff document comes from a stub (argv[5]), and the session starts with one turn to hand off.
// - `host-step`: the RPC host's own step after a session change committed, its input gate's record of the change.
// - `none`: no step fails.
const root = process.argv[2];
const cause = process.argv[3];
const fault = process.argv[4] ?? "bash";
if (!root || root.startsWith("-") || !cause) {
	throw new Error("committed-failure-rpc-agent: expected the temp root and the failure's cause as arguments");
}
process.chdir(root);
const cwd = process.cwd();
const startupModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;

const handoffDocument = process.argv[5] ?? "";

if (fault === "bash") {
	const finish = BashRunner.prototype.finishSessionTransition;
	BashRunner.prototype.finishSessionTransition = function (
		this: BashRunner,
		transition: BashSessionTransition,
		success: boolean,
	): void {
		finish.call(this, transition, success);
		if (success) throw new Error(cause);
	};
} else if (fault === "model-record") {
	// A served session writes its model records through the records its commit point claimed.
	const claim = SessionManager.prototype.claimSelectionRecords;
	SessionManager.prototype.claimSelectionRecords = function (this: SessionManager) {
		const records = claim.call(this);
		return {
			...records,
			appendModelChange: (model, ...rest) => {
				if (model !== `${startupModel.provider}/${startupModel.id}`) throw new Error(cause);
				return records.appendModelChange(model, ...rest);
			},
		};
	};
} else if (fault === "handoff-install") {
	let armed = false;
	SessionHandoff.prototype.generateDocument = async () => {
		// The next install is the one after the compaction's append: generation reads the conversation, it does not
		// install one.
		armed = true;
		return { document: handoffDocument };
	};
	const replace = AgentSession.prototype.replaceMessagesFromSessionContext;
	AgentSession.prototype.replaceMessagesFromSessionContext = function (this: AgentSession, messages): void {
		if (armed) {
			armed = false;
			throw new Error(cause);
		}
		replace.call(this, messages);
	};
} else if (fault === "host-step") {
	RpcUserInputGate.prototype.commitSessionChange = () => {
		throw new Error(cause);
	};
} else if (fault !== "none") {
	throw new Error(`committed-failure-rpc-agent: unknown fault ${fault}`);
}

const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: startupModel, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
const session = new AgentSession({
	agent,
	sessionManager,
	// A handoff keeps the newest turn and summarizes the one before it.
	settings: Settings.isolated(
		fault === "handoff-install"
			? {
					"compaction.enabled": true,
					"compaction.autoContinue": false,
					"compaction.asyncEnabled": false,
					"compaction.keepRecentTokens": 1,
				}
			: { "compaction.enabled": false },
	),
	modelRegistry,
});
if (fault === "handoff-install") {
	sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }], timestamp: Date.now() - 2 });
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "seed response" }],
		api: startupModel.api,
		provider: startupModel.provider,
		model: startupModel.id,
		stopReason: "stop",
		usage: {
			input: 16,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 24,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now() - 1,
	});
}
await runRpcMode(session);
