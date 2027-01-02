import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { listUserInputBuiltinCommands } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-user-input-handler";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

// Real RPC mode; only the model response is scripted. A bridge extension: `/bridge <text>` forwards
// `<text>` through `pi.sendUserInput` and reports the result as a `notify` UI request; `/bridge-builtins`
// reports each built-in's `terminalOnly` mark from `listUserInputBuiltinCommands()` the same way.
const authStorage = await AuthStorage.create(path.join(process.cwd(), "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage, path.join(process.cwd(), "models.yml"));
const sessionManager = SessionManager.inMemory(process.cwd());
const runtime = new ExtensionRuntime();
const extension = await loadExtensionFromFactory(
	pi => {
		pi.registerCommand("bridge", {
			handler: async (args, ctx) => {
				const result = await pi.sendUserInput(args);
				ctx.ui.notify(JSON.stringify(result));
			},
		});
		pi.registerCommand("bridge-builtins", {
			handler: async (_args, ctx) => {
				const marks = listUserInputBuiltinCommands().map(command => [command.name, command.terminalOnly]);
				ctx.ui.notify(JSON.stringify(Object.fromEntries(marks)));
			},
		});
	},
	process.cwd(),
	new EventBus(),
	runtime,
	"bridge",
);
const extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
const mock = createMockModel({ handler: { content: ["ok"] } });
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager,
	settings: Settings.isolated({ "compaction.enabled": false, "title.icons": "boring" }),
	modelRegistry,
	extensionRunner,
});
await runRpcMode(session);
