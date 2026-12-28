import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// Real SDK session and RPC dispatch; only the model is scripted. Its first turn calls a tool that sends 96 updates,
// each 8 KiB larger than the one before; its second turn creates `tool-returned` in the working directory.
const cwd = process.cwd();
const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
authStorage.keys.setRuntime("anthropic", "test-key");
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	sessionManager: SessionManager.inMemory(cwd),
	authStorage,
	modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
	settings: Settings.isolated({}),
	model: getBundledModel("anthropic", "claude-sonnet-4-5"),
	disableExtensionDiscovery: true,
	skills: [],
	contextFiles: [],
	workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	extensions: [
		pi => {
			pi.registerTool({
				name: "grow",
				label: "Grow",
				description: "Sends updates that each repeat all output so far.",
				loadMode: "essential",
				parameters: type({}),
				async execute(_toolCallId, _params, _signal, onUpdate) {
					for (let count = 1; count <= 96; count++) {
						onUpdate?.({ content: [{ type: "text", text: "x".repeat(count * 8192) }] });
						// The session forwards the update before the next one, as it does for a real tool.
						await Bun.sleep(0);
					}
					return { content: [{ type: "text", text: "final result" }] };
				},
			});
		},
	],
});
const mock = createMockModel({
	responses: (async function* () {
		yield { content: [{ type: "toolCall", id: "call-1", name: "grow", arguments: {} }] };
		await Bun.write(path.join(cwd, "tool-returned"), "");
		yield { content: ["done"] };
	})(),
});
session.agent.streamFn = mock.stream;
await runRpcMode(session);
